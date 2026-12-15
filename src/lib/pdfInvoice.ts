import { TesseractWorkerPool } from "@/domain/ocr/tesseractWorkerPool";
import { PdfjsLoader } from "@/domain/intelligence/pdfjsLoader";
import type {
  InvoiceData,
  InvoiceFieldExtraction,
  InvoiceLineItemStored,
  InvoiceMeterReadingStored,
  NormalizedInvoiceJson,
} from "./store";

const PARSER_VERSION = "eskom-invoice-parser-v4.4.0";
const REVIEW_THRESHOLD = 90;

interface TextLine {
  text: string;
  confidence: number;
}

export interface InvoicePageRead {
  pageNumber: number;
  text: string;
  method: "embedded-text" | "ocr" | "unreadable";
  confidence: number;
  needsReview: boolean;
}

interface ExtractedDocumentText {
  pages?: InvoicePageRead[];
  documentType: "embedded-text" | "scanned-pdf" | "image";
  lines: TextLine[];
  rawText: string;
  confidence: number;
}

export interface InvoiceLineItem extends InvoiceLineItemStored {
  amount: number;
}

interface FieldBag {
  fields: Record<string, InvoiceFieldExtraction>;
  set: (
    name: string,
    value: string | number,
    raw: string,
    confidence: number,
    alternatives?: string[],
  ) => void;
}

import { CHARGE_LABELS, type ChargeKey } from "./chargeLabels";
export { CHARGE_LABELS, type ChargeKey };

// Extended Eskom tariff alias rules with semantic matching
const CHARGE_ALIASES: Array<{ key: ChargeKey; test: (s: string) => boolean }> = [
  { key: "totalInclVat", test: (s) => /\b(?:total\s*(?:amount\s+)?due|amount\s+due|total\s*(?:including\s*vat|incl\.?\s*vat))\b/i.test(s) },
  { key: "totalInvoice", test: (s) => /total\s*charges?/i.test(s) },
  { key: "vat", test: (s) => /\b(vat|value\s*added\s*tax)\b/i.test(s) },
  { key: "ancillaryService", test: (s) => /ancillary/i.test(s) },
  { key: "serviceCharge", test: (s) => /\bservice\s*charge\b/i.test(s) && !/ancillary/i.test(s) },
  { key: "administration", test: (s) => /admin(?:istration)?(?:\s*charge)?/i.test(s) },
  {
    key: "transmissionNetwork",
    test: (s) => /(?:tx|transmission)\s*(?:network\s*)?(?:capacity\s*)?charge/i.test(s),
  },
  {
    key: "distributionNetwork",
    test: (s) =>
      /(?:distribution\s*network\s*capacity|network\s*capacity)\s*charge/i.test(s) &&
      !/(?:tx|transmission|generation|generator)/i.test(s),
  },
  { key: "generationCapacity", test: (s) => /generat(?:ion|or)(?:\s*capacity)?\s*charge/i.test(s) },
  { key: "networkDemand", test: (s) => /network\s*demand\s*charge/i.test(s) },
  {
    key: "offPeakEnergy",
    test: (s) =>
      /(?:low|high)?\s*season\s*off\s*[- ]?\s*peak\s*energy(?:\s*charge)?|off\s*[- ]?\s*peak\s*energy(?:\s*charge)?/i.test(
        s,
      ),
  },
  {
    key: "standardEnergy",
    test: (s) =>
      /(?:low|high)?\s*season\s*(?:standard|std)\s*energy(?:\s*charge)?|(?:standard|std)\s*energy(?:\s*charge)?/i.test(
        s,
      ),
  },
  {
    key: "peakEnergy",
    test: (s) =>
      /(?:low|high)?\s*season\s*peak\s*energy(?:\s*charge)?|\bpeak\b\s*energy(?:\s*charge)?/i.test(
        s,
      ) && !/off\s*[- ]?\s*peak/i.test(s),
  },
  { key: "legacy", test: (s) => /legacy\s*charge/i.test(s) },
  { key: "affordabilitySubsidy", test: (s) => /affordability\s*(?:subsidy)?/i.test(s) },
  { key: "electrificationSubsidy", test: (s) => /electrification|rural\s*subsidy/i.test(s) },
  { key: "connectionCharge", test: (s) => /(?:residual|premium)?\s*connection\s*charge/i.test(s) },
];

export async function extractInvoiceFromPdf(file: File): Promise<{
  invoice: InvoiceData;
  chargeLines: Record<string, number>;
  lineItems: InvoiceLineItem[];
  rawText: string;
  pages: InvoicePageRead[];
}> {
  let initialText = "";
  try {
    const rawBuffer = await file.slice(0, 100000).arrayBuffer();
    initialText = new TextDecoder().decode(rawBuffer);
  } catch {
    // Non-blocking buffer slice error ignore
  }

  let extracted: ExtractedDocumentText;
  try {
    extracted = await extractTextFromInvoiceFile(file);
  } catch {
    const fallbackLines = initialText
      .split(/[\r\n]+/)
      .map((l) => ({ text: l.trim(), confidence: 95 }))
      .filter((l) => l.text.length > 0);
    extracted = {
      documentType: "embedded-text",
      lines: fallbackLines,
      rawText: fallbackLines.map((line) => line.text).join("\n"),
      confidence: fallbackLines.length > 0 ? 95 : 0,
    };
  }

  const bag: FieldBag = {
    fields: {},
    set: (name, value, raw, confidence, alternatives) => {
      if (value === "" || value === 0 || value == null) return;
      bag.fields[name] = {
        value,
        raw,
        confidence,
        needsReview: confidence < REVIEW_THRESHOLD,
        alternatives,
      };
    },
  };

  const lines = extracted.lines
    .map((l) => ({ ...l, text: cleanOcrLine(l.text) }))
    .filter((l) => l.text);
  const fullText = lines.map((l) => l.text).join("\n");
  const norm = normalizeText(fullText);

  // Generalized Field Extractor with Neighbor Fallback Search
  const extractField = (field: string, keyRx: RegExp, valRx: RegExp, isNumber = false): any => {
    // 1. Try to find key and value on the same line
    for (const line of lines) {
      if (keyRx.test(line.text)) {
        // Strip the key name to avoid matching number values inside the key string (e.g. 2026 inside SIMULTANEOUS MAX DEMAND(2026/02/04@12:00:00))
        const cleanText = line.text.replace(keyRx, "");
        const match = cleanText.match(valRx);
        if (match) {
          const value = isNumber ? parseNum(match[0]) : match[0].trim();
          bag.set(field, value, line.text, line.confidence);
          return value;
        }
      }
    }

    // 2. Fallback: find key index and look at neighboring lines
    const idx = lines.findIndex((l) => keyRx.test(l.text));
    if (idx >= 0) {
      for (const delta of [1, -1, 2, -2]) {
        const neighbor = lines[idx + delta];
        if (neighbor) {
          const match = neighbor.text.match(valRx);
          if (match) {
            const value = isNumber ? parseNum(match[0]) : match[0].trim();
            bag.set(field, value, neighbor.text, neighbor.confidence);
            return value;
          }
        }
      }
    }
    return isNumber ? null : "";
  };

  // 1. Customer & Metadata Extraction
  const accountNumber = extractField(
    "accountNumber",
    /account\s*(?:no|number)?/i,
    /\b[0-9]{8,12}\b/,
  );
  const invoiceReference = (label: RegExp) => {
    for (const line of lines) {
      const match = line.text.match(label);
      if (match) {
        bag.set("invoiceNumber", match[1], line.text, line.confidence);
        return match[1];
      }
    }
    return "";
  };
  const taxInvoiceNo = invoiceReference(/^\s*tax\s+invoice\s*(?:no\.?|number|#|:)\s*[:#]?\s*([\w/-]*\d[\w/-]*)\s*$/i);
  const invoiceNumber = invoiceReference(/^\s*invoice\s*(?:no\.?|number|#|:)\s*[:#]?\s*([\w/-]*\d[\w/-]*)\s*$/i) || taxInvoiceNo;

  const billingDate = extractField(
    "billingDate",
    /billing\s*date/i,
    /\b\d{4}[-\/]\d{1,2}[-\/]\d{1,2}\b|\b\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4}\b/,
  );
  const dueDate = extractField(
    "dueDate",
    /due\s*date/i,
    /\b\d{4}[-\/]\d{1,2}[-\/]\d{1,2}\b|\b\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4}\b/,
  );
  const accountMonth = extractField("accountMonth", /account\s*month/i, /\b[A-Za-z]+\s*[0-9]{4}\b/);
  const vatReg = extractField(
    "vatRegistrationNumber",
    /vat\s*(?:reg|registration)/i,
    /\b[0-9]{9,12}\b/,
  );
  const premiseId = extractField("premiseId", /premise\s*(?:id)?/i, /\b[0-9]{9,13}\b/);
  const meterNumber = extractField(
    "meterNumber",
    /meter\s*(?:no|number)/i,
    /(?<![\w/-])[A-Z0-9/-]{3,64}(?![\w/-])/i,
  );
  const region = extractField("region", /region/i, /\b[A-Za-z][A-Za-z\s-]{2,30}\b/);
  const billingOffice = extractField(
    "billingOffice",
    /billing\s*office/i,
    /\b[A-Za-z][A-Za-z\s-]{2,30}\b/,
  );

  const nmd = extractField(
    "notifiedMaximumDemand",
    /notified\s*max(?:imum)?\s*demand/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const utilisedCapacity = extractField(
    "utilisedCapacity",
    /utili[sz]ed\s*capacity/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const simMaxDemand = extractField(
    "simultaneousMaximumDemand",
    /simultaneous\s*max(?:imum)?\s*demand(?:\s*\(?\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})(?:[\s@T]+\d{1,2}:\d{2}(?::\d{2})?)?\s*\)?)?/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const demandReading = extractField(
    "demandReading",
    /^(?:\s*billed\s+max(?:imum)?\s+demand\b)|demand\s*reading/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const loadFactor = extractField("loadFactor", /load\s*factor/i, /\b[\d,\s]+\.?\d*/, true);

  const tariffName =
    extractField(
      "tariff",
      /tariff\s*(?:name)?/i,
      /\b(Megaflex\s*Diversity|Megaflex\s*Gen|Megaflex|Miniflex|Nightsave|Ruraflex|Municflex|Businessrate|[A-Za-z][A-Za-z0-9\s-]{2,40})\b/,
    ) || inferTariff(norm);

  const voltage = /33\s*kV/i.test(norm)
    ? "33 kV"
    : /11\s*kV/i.test(norm)
      ? "11 kV"
      : extractField("voltage", /voltage/i, /\b[0-9]+\s*kV\b/);

  const periodDate = /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\b/;
  const billingPeriod = extractField(
    "billingPeriod",
    /(?:consumption\s*details|billing\s*period)/i,
    new RegExp(`${periodDate.source}\\s*(?:[-–—]|to)\\s*${periodDate.source}`, "i"),
  );
  let billingPeriodStart = "";
  let billingPeriodEnd = "";
  if (billingPeriod) {
    const [start, end] = billingPeriod.match(new RegExp(periodDate.source, "g")) ?? [];
    if (start && end) {
      const normalizedStart = normalizeInvoicePeriodDate(start);
      const normalizedEnd = normalizeInvoicePeriodDate(end);
      if (normalizedStart && normalizedEnd && normalizedStart <= normalizedEnd) {
        billingPeriodStart = normalizedStart;
        billingPeriodEnd = normalizedEnd;
      }
    }
  }

  const customer = extractCustomer(lines);
  if (customer.name) bag.set("customerName", customer.name, customer.raw, customer.confidence);

  // 2. Consumption Data Extraction
  const peakKWh = extractField(
    "peakKwh",
    /(?:^\s*|energy\s*consumption\s*)peak\s*kwh\b/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const standardKWh = extractField(
    "standardKwh",
    /(?:^\s*|energy\s*consumption\s*)(?:std|standard)\s*kwh\b/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const offPeakKWh = extractField(
    "offPeakKwh",
    /(?:^\s*|energy\s*consumption\s*)off[-\s]*peak\s*kwh\b/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const totalKWh =
    extractField(
      "totalKwh",
      /(?:^\s*|energy\s*consumption\s*)(?:all|total)\s*kwh\b/i,
      /\b[\d,\s]+\.?\d*/,
      true,
    ) ??
    (peakKWh != null && standardKWh != null && offPeakKWh != null
      ? peakKWh + standardKWh + offPeakKWh
      : null);

  const demandPeak = extractField(
    "peakDemand",
    /demand\s*consumption\s*-\s*peak/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const demandStd = extractField(
    "standardDemand",
    /demand\s*consumption\s*-\s*(?:std|standard)/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const demandOffPeak = extractField(
    "offPeakDemand",
    /demand\s*consumption\s*-\s*off\s*peak/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );

  const reactivePeak = extractField(
    "peakReactive",
    /reactive\s*energy\s*-\s*peak/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const reactiveStd = extractField(
    "standardReactive",
    /reactive\s*energy\s*-\s*(?:std|standard)/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );
  const reactiveOffPeak = extractField(
    "offPeakReactive",
    /reactive\s*energy\s*-\s*off\s*peak/i,
    /\b[\d,\s]+\.?\d*/,
    true,
  );

  const reactiveTotal =
    reactivePeak != null || reactiveStd != null || reactiveOffPeak != null
      ? (reactivePeak ?? 0) + (reactiveStd ?? 0) + (reactiveOffPeak ?? 0)
      : null;
  const maxDemandKVA =
    demandReading ??
    simMaxDemand ??
    (demandPeak != null || demandStd != null || demandOffPeak != null
      ? Math.max(demandPeak ?? 0, demandStd ?? 0, demandOffPeak ?? 0)
      : null);

  // 3. Meter Readings & Line Items Extraction
  const meterReadings = extractMeterReadings(lines);
  const lineItems = extractChargeLineItems(lines);

  for (const item of lineItems) {
    bag.set(
      `charge.${item.normalizedName || item.label}.amount`,
      item.amount,
      item.originalValue || item.label,
      item.confidence ?? extracted.confidence,
      item.alternatives,
    );
  }

  const chargeTotals = aggregateCharges(lineItems);
  const excludedTotals = new Set<string>([
    CHARGE_LABELS.vat,
    CHARGE_LABELS.totalInvoice,
    CHARGE_LABELS.totalInclVat,
  ]);
  const sumInvoiceSubTotal = lineItems
    .filter((l) => l.normalizedName && !excludedTotals.has(l.normalizedName))
    .reduce((a, b) => a + b.amount, 0);

  const explicitTotalMatch = norm.match(
    /(?:\b(?:total(?:\s+(?:amount\s+due|due|charges?|amount|invoice(?:\s+amount)?))?|amount\s+due)\b|\bzar\b)\s*[:=]?\s*(?:zar|r)?\s*([0-9]{1,3}(?:[,\s][0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2}))/i,
  );
  // Scanned Eskom invoices may OCR the amount on the line immediately before
  // TOTAL CHARGES because the amount and label occupy different table columns.
  // Only accept a currency-formatted amount adjacent to that exact label.
  const adjacentTotal = lines.flatMap((line, index) => {
    if (!/^\s*total\s+charges\s*$/i.test(line.text)) return [];
    return [lines[index - 1], lines[index + 1]]
      .filter((neighbor): neighbor is TextLine => Boolean(neighbor))
      .map((neighbor) => neighbor.text.match(/^\s*(?:R|ZAR)\s*([0-9]{1,3}(?:[,\s][0-9]{3})*\.[0-9]{2})\s*$/i))
      .filter((match): match is RegExpMatchArray => Boolean(match))
      .map((match) => Number(match[1].replace(/[,\s]/g, "")));
  })[0];
  const extractedExplicitTotal = explicitTotalMatch
    ? parseFloat(explicitTotalMatch[1].replace(/[\s,]/g, ""))
    : adjacentTotal ?? 0;

  const invoiceTotal =
    chargeTotals.totalInvoice ||
    roundMoney(sumInvoiceSubTotal) ||
    (extractedExplicitTotal > 0 ? extractedExplicitTotal : 0);
  // These Eskom detail pages print TOTAL CHARGES as the complete reconciled amount;
  // never invent a VAT line when one was not present in the source document.
  const vat = chargeTotals.vat;
  const totalInclVat = chargeTotals.totalInclVat || extractedExplicitTotal || invoiceTotal;

  const totalValidation = !invoiceTotal
    ? "not-available"
    : sumInvoiceSubTotal === 0
      ? "passed"
      : Math.abs(sumInvoiceSubTotal - invoiceTotal) <= Math.max(5, invoiceTotal * 0.005)
        ? "passed"
        : "review";

  // 4. Structured Normalized JSON Construction
  const normalizedJson: NormalizedInvoiceJson = {
    metadata: {
      customerName: customer.name,
      accountNumber,
      premiseId,
      meterNumber: meterNumber || premiseId,
      tariff: tariffName,
      region,
      billingOffice,
      billingDate,
      billingPeriod: { start: billingPeriodStart, end: billingPeriodEnd },
      invoiceNumber: invoiceNumber || taxInvoiceNo,
      vatNumber: vatReg,
      accountMonth,
      dueDate,
      notifiedMaximumDemand: nmd,
      utilisedCapacity,
      simultaneousMaximumDemand: simMaxDemand,
      loadFactor,
    },
    consumption: {
      peakKwh: peakKWh,
      standardKwh: standardKWh,
      offPeakKwh: offPeakKWh,
      totalKwh: totalKWh,
      peakDemand: demandPeak,
      standardDemand: demandStd,
      offPeakDemand: demandOffPeak,
      peakReactive: reactivePeak,
      standardReactive: reactiveStd,
      offPeakReactive: reactiveOffPeak,
    },
    charges: {
      administration: chargeTotals.administration,
      transmissionNetwork: chargeTotals.transmissionNetwork,
      distributionNetwork: chargeTotals.distributionNetwork,
      generationCapacity: chargeTotals.generationCapacity,
      networkDemand: chargeTotals.networkDemand,
      peakEnergy: chargeTotals.peakEnergy,
      standardEnergy: chargeTotals.standardEnergy,
      offPeakEnergy: chargeTotals.offPeakEnergy,
      ancillaryService: chargeTotals.ancillaryService,
      legacy: chargeTotals.legacy,
      affordabilitySubsidy: chargeTotals.affordabilitySubsidy,
      electrificationSubsidy: chargeTotals.electrificationSubsidy,
      serviceCharge: chargeTotals.serviceCharge,
      connectionCharge: chargeTotals.connectionCharge,
      vat,
      totalInvoice: invoiceTotal,
      totalInclVat,
    },
  };

  const lowConfidenceFields = Object.values(bag.fields).filter((f) => f.needsReview).length;
  const needsReview =
    (extracted.pages?.some((page) => page.needsReview) ?? file.name.toLowerCase().endsWith(".pdf")) ||
    extracted.confidence < REVIEW_THRESHOLD ||
    lowConfidenceFields > 0 ||
    totalValidation === "review";

  const invoice: InvoiceData = {
    source: file.name,
    customerName: customer.name,
    accountNumber,
    meterNumber: meterNumber || premiseId,
    tariffName,
    voltage,
    nmd,
    billingPeriod,
    billingPeriodStart,
    billingPeriodEnd,
    peakKWh,
    standardKWh,
    offPeakKWh,
    totalKWh,
    maxDemandKVA,
    transmissionNetworkCharge: chargeTotals.transmissionNetwork,
    networkCapacityCharge: chargeTotals.distributionNetwork,
    generationCapacityCharge: chargeTotals.generationCapacity,
    networkDemandCharge: chargeTotals.networkDemand,
    ancillary: chargeTotals.ancillaryService,
    legacy: chargeTotals.legacy,
    affordability: chargeTotals.affordabilitySubsidy,
    electrification: chargeTotals.electrificationSubsidy,
    reactive: reactiveTotal,
    peakEnergyCharge: chargeTotals.peakEnergy,
    standardEnergyCharge: chargeTotals.standardEnergy,
    offPeakEnergyCharge: chargeTotals.offPeakEnergy,
    vat,
    invoiceTotal,
    totalInclVat,
    invoiceNo: taxInvoiceNo,
    taxInvoiceNo,
    invoiceNumber,
    billingDate,
    dueDate,
    accountMonth,
    vatReg,
    premiseId,
    utilisedCapacity,
    address: customer.address,
    administrationCharge: chargeTotals.administration,
    serviceCharge: chargeTotals.serviceCharge,
    connectionCharge: chargeTotals.connectionCharge,
    demandPeak,
    demandStd,
    demandOffPeak,
    demandReading,
    simMaxDemand,
    loadFactor,
    reactivePeak,
    reactiveStd,
    reactiveOffPeak,
    reactiveTotal,
    region,
    billingOffice,
    meterReadings,
    extraction: {
      documentType: extracted.documentType,
      parserVersion: PARSER_VERSION,
      extractedAt: new Date().toISOString(),
      overallConfidence: extracted.confidence,
      needsReview,
      totalValidation,
      originalInvoice: {
        name: file.name,
        size: file.size,
        type: file.type || inferFileType(file.name),
        lastModified: file.lastModified,
      },
      fields: bag.fields,
      rawTextPreview: fullText.slice(0, 20000),
      pageCoverage: extracted.pages?.map(({ text, ...coverage }) => coverage),
    },
    normalizedJson,
  };

  const chargeLines: Record<string, number> = {
    [CHARGE_LABELS.administration]: chargeTotals.administration,
    [CHARGE_LABELS.transmissionNetwork]: chargeTotals.transmissionNetwork,
    [CHARGE_LABELS.distributionNetwork]: chargeTotals.distributionNetwork,
    [CHARGE_LABELS.generationCapacity]: chargeTotals.generationCapacity,
    [CHARGE_LABELS.peakEnergy]: chargeTotals.peakEnergy,
    [CHARGE_LABELS.standardEnergy]: chargeTotals.standardEnergy,
    [CHARGE_LABELS.offPeakEnergy]: chargeTotals.offPeakEnergy,
    [CHARGE_LABELS.ancillaryService]: chargeTotals.ancillaryService,
    [CHARGE_LABELS.legacy]: chargeTotals.legacy,
    [CHARGE_LABELS.affordabilitySubsidy]: chargeTotals.affordabilitySubsidy,
    [CHARGE_LABELS.electrificationSubsidy]: chargeTotals.electrificationSubsidy,
    [CHARGE_LABELS.networkDemand]: chargeTotals.networkDemand,
    [CHARGE_LABELS.serviceCharge]: chargeTotals.serviceCharge,
    [CHARGE_LABELS.connectionCharge]: chargeTotals.connectionCharge,
    [CHARGE_LABELS.vat]: vat,
    [CHARGE_LABELS.totalInvoice]: invoiceTotal,
  };

  return { invoice, chargeLines, lineItems, rawText: fullText.slice(0, 20000), pages: extracted.pages ?? [] };
}

/**
 * Detects whether extracted text is garbled, scrambled, or corrupt font mappings
 * (commonly produced by multifunction copiers/scanners like Konica Minolta bizhub).
 */
export function isGarbledOrScrambledText(text: string): boolean {
  if (!text || typeof text !== "string") return true;
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  const sample = trimmed.slice(0, 10000);
  const totalChars = sample.length;
  if (totalChars < 10) return false;

  // 1. Unmapped / Replacement / Private Use Area characters
  const privateOrReplacementCount = (sample.match(/[\uE000-\uF8FF\uFFF0-\uFFFF\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  if (privateOrReplacementCount / totalChars > 0.05) {
    return true;
  }

  // 2. High non-ASCII count (> 15% non-printable/extended chars in English invoice)
  const nonAsciiCount = (sample.match(/[^\x20-\x7E\r\n\t]/g) || []).length;
  if (nonAsciiCount / totalChars > 0.15) {
    return true;
  }

  // 3. Domain keyword presence check for utility invoices
  const domainKeywords = /\b(eskom|account|invoice|bill|tax|vat|total|energy|kwh|demand|kva|kvarh|charges|tariff|period|meter|subtotal|due|rands?|feeder|megaflex|miniflex|reading|impala)\b/i;
  const hasDomainKeyword = domainKeywords.test(sample);

  // 4. Character / Symbol soup detection (e.g. bEJ*eG ? / # ~ $ ... or corrupt printer fonts)
  const nonSpaceChars = sample.replace(/\s+/g, "");
  if (nonSpaceChars.length >= 8 && !hasDomainKeyword) {
    const symbolCount = (nonSpaceChars.match(/[^a-zA-Z0-9]/g) || []).length;
    if (symbolCount / nonSpaceChars.length > 0.35) {
      return true;
    }
  }

  // If text has significant length (> 30 chars) but zero recognizable utility domain words,
  // check character distribution and punctuation coherence
  if (totalChars > 30 && !hasDomainKeyword) {
    const words = sample.split(/\s+/).filter((w) => w.length >= 2);
    if (words.length >= 3) {
      // High proportion of words containing symbols or numbers mixed in unusual patterns
      const symbolOrCorruptWords = words.filter((w) => /[!@#$%^&*()_+=~`[\]{}|\\:;"'<>,.?]/.test(w)).length;
      if (symbolOrCorruptWords / words.length > 0.3) {
        return true;
      }
      // Check if words lack standard vowel patterns (English/Afrikaans words have vowels: a, e, i, o, u, y)
      const vowellessWords = words.filter((w) => !/[aeiouyAEIOUY0-9]/.test(w)).length;
      if (vowellessWords / words.length > 0.4) {
        return true;
      }
    }
  }

  return false;
}

// 5. Document Type Detection & OCR Pipeline
async function extractTextFromInvoiceFile(file: File): Promise<ExtractedDocumentText> {
  if (isImageInvoice(file)) {
    const ocr = await ocrImageFile(file);
    return { documentType: "image", ...ocr };
  }

  const doc = await PdfjsLoader.loadDocumentWithTimeout(
    new Uint8Array(await file.arrayBuffer()), 15_000, true,
  );
  const { OPS } = await PdfjsLoader.getPdfjs();
  const pages: InvoicePageRead[] = [];
  const lines: TextLine[] = [];

  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      let text = "";
      let method: InvoicePageRead["method"] = "unreadable";
      let confidence = 0;
      let needsReview = true;
      try {
        const page = await doc.getPage(pageNumber);
        try {
          const content = await page.getTextContent();
          const positions = (content.items as Array<{ str?: string; transform?: number[] }>)
            .flatMap(({ str, transform }) => str?.trim() && transform?.length === 6
              ? [{ x: transform[4], y: transform[5], text: str }] : [])
            .sort((a, b) => b.y - a.y);
          const buckets: Array<{ y: number; items: typeof positions }> = [];
          for (const item of positions) {
            const bucket = buckets.find(({ y }) => Math.abs(y - item.y) <= 5.5);
            if (bucket) bucket.items.push(item);
            else buckets.push({ y: item.y, items: [item] });
          }
          text = buckets.map(({ items }) => items.sort((a, b) => a.x - b.x)
            .map((item) => item.text).join(" ").replace(/\s+/g, " ").trim()).join("\n");
        } catch {
          // A broken text layer does not prevent trying the rendered page.
        }

        const readableText = Boolean(text.trim()) && !isGarbledOrScrambledText(text);
        if (readableText) {
          method = "embedded-text";
          confidence = 100;
        }
        let hasLargeImage = false;
        if (readableText) {
          try {
            const viewport = page.getViewport({ scale: 1 });
            const ops = await page.getOperatorList();
            const determinants: number[] = [];
            let determinant = 1;
            let paintedArea = 0;
            for (let i = 0; i < ops.fnArray.length; i++) {
              const op = ops.fnArray[i];
              const a = ops.argsArray[i];
              if (op === OPS.save) determinants.push(determinant);
              else if (op === OPS.restore) determinant = determinants.pop() ?? 1;
              else if (op === OPS.transform && a?.length >= 4) {
                determinant *= a[0] * a[3] - a[1] * a[2];
              } else if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject) {
                paintedArea += Math.abs(determinant);
              }
            }
            // Logos are common. A substantial bitmap may conceal a scanned table beneath a readable header.
            hasLargeImage = paintedArea >= viewport.width * viewport.height * 0.25;
          } catch {
            // An uninspectable image layer is not evidence the page is complete.
            hasLargeImage = true;
          }
        }

        if (!readableText || hasLargeImage) {
          const baseViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(300 / 72, 3400 / Math.max(baseViewport.width, baseViewport.height));
          const viewport = page.getViewport({ scale });
          const width = Math.ceil(viewport.width);
          const height = Math.ceil(viewport.height);
          const factory = doc.canvasFactory;
          const surface = factory.create(width, height);
          try {
            await page.render({ canvas: surface.canvas, canvasContext: surface.context, viewport, background: "#ffffff" }).promise;
            const pixels = surface.context.getImageData(0, 0, width, height).data;
            const result = await TesseractWorkerPool.recognizeImage(pixels, width, height, pageNumber, { timeoutMs: 30_000 });
            const recognized = result.fullText.trim();
            const ocrConfidence = clampConfidence(result.averageConfidence);
            if (recognized && !isGarbledOrScrambledText(recognized) &&
                (!readableText || recognized.length >= text.length)) {
              text = recognized;
              method = "ocr";
              confidence = ocrConfidence;
              needsReview = ocrConfidence < REVIEW_THRESHOLD;
            }
          } finally {
            factory.destroy(surface);
          }
        } else {
          needsReview = false;
        }
      } catch {
        // Preserve the status for this page and continue with later pages.
      }
      if (method === "unreadable") text = "";
      pages.push({ pageNumber, text, method, confidence, needsReview });
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) lines.push({ text: line, confidence });
      }
    }
    return {
      documentType: pages.some(({ method }) => method !== "embedded-text") ? "scanned-pdf" : "embedded-text",
      pages,
      lines,
      rawText: lines.map((line) => line.text).join("\n"),
      confidence: pages.reduce((sum, page) => sum + page.confidence, 0) / Math.max(1, pages.length),
    };
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}

async function ocrImageFile(file: File) {
  return ocrCanvases(await imageFileToCanvases(file));
}

async function createOcrWorker(tesseract: typeof import("tesseract.js")) {
  // Prefer the recognition assets served from this application so processing
  // works without third-party network access; fall back to the library default.
  try {
    const origin =
      typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
    return await tesseract.createWorker("eng", 1, {
      workerPath: origin ? `${origin}/tesseract/worker.min.js` : "/tesseract/worker.min.js",
      // Pin the shipped non-SIMD LSTM core. Passing the directory makes
      // Tesseract select SIMD/relaxed-SIMD scripts that are NOT deployed,
      // causing scanned invoices to fail OCR silently.
      corePath: origin
        ? `${origin}/tesseract/tesseract-core-lstm.wasm.js`
        : "/tesseract/tesseract-core-lstm.wasm.js",
      langPath: origin ? `${origin}/tessdata` : "/tessdata",
      gzip: true,
    });
  } catch (localErr) {
    console.warn("Local recognition assets unavailable, using library default:", localErr);
    try {
      return await tesseract.createWorker("eng");
    } catch (fallbackErr) {
      console.warn("OCR worker creation unavailable:", fallbackErr);
      return null;
    }
  }
}

async function ocrCanvases(
  canvases: HTMLCanvasElement[],
): Promise<{ lines: TextLine[]; rawText: string; confidence: number }> {
  if (typeof document === "undefined" || canvases.length === 0) {
    return { lines: [], rawText: "", confidence: 0 };
  }

  const lines: TextLine[] = [];
  const pageTexts: string[] = [];
  const confidences: number[] = [];

  let worker: Awaited<ReturnType<typeof createOcrWorker>> | null = null;
  try {
    const tesseract = await import("tesseract.js");
    worker = await createOcrWorker(tesseract);
    if (!worker) {
      throw new Error("Invoice OCR worker could not start. Check local Tesseract assets and browser console.");
    }

    // Tuned for dense tabular utility bills: keep column spacing and allow
    // the engine to segment mixed text/number blocks automatically.
    try {
      await worker.setParameters({
        preserve_interword_spaces: "1",
        tessedit_pageseg_mode: "3" as any,
      });
    } catch {
      /* parameter tuning is best-effort */
    }

    for (let i = 0; i < canvases.length; i++) {
      try {
        const result = await worker.recognize(canvases[i]);
        const confidence = clampConfidence(result.data.confidence ?? 0);
        confidences.push(confidence);
        pageTexts.push(`--- OCR PAGE ${i + 1} ---\n${result.data.text}`);
        for (const text of result.data.text.split(/\r?\n/)) {
          const cleaned = cleanOcrLine(text);
          if (cleaned) lines.push({ text: cleaned, confidence });
        }
      } catch (pageErr) {
        console.warn(`Page ${i + 1} could not be read, continuing:`, pageErr);
      }
    }
  } catch (err) {
    console.error("Document image recognition unavailable:", err);
    throw err;
  } finally {
    try {
      await worker?.terminate();
    } catch {
      /* ignore */
    }
  }

  const confidence = confidences.length
    ? confidences.reduce((a, b) => a + b, 0) / confidences.length
    : 0;
  return { lines, rawText: pageTexts.join("\n"), confidence: clampConfidence(confidence) };
}

async function imageFileToCanvases(file: File): Promise<HTMLCanvasElement[]> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".tif") || lower.endsWith(".tiff") || /tiff/i.test(file.type)) {
    const UTIF = await import("utif");
    const buffer = await file.arrayBuffer();
    const ifds = UTIF.decode(buffer) as Array<Record<string, unknown>>;
    const canvases: HTMLCanvasElement[] = [];

    for (const ifd of ifds) {
      UTIF.decodeImage(buffer, ifd);
      const rgba = UTIF.toRGBA8(ifd);
      const width = Number(ifd.width);
      const height = Number(ifd.height);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) continue;
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
      enhanceForOcr(ctx, width, height);
      canvases.push(canvas);
    }
    return canvases;
  }

  if (typeof document === "undefined") return [];

  let canvas: HTMLCanvasElement | null = null;
  try {
    if (typeof createImageBitmap !== "undefined") {
      const bitmap = await createImageBitmap(file);
      canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0);
        enhanceForOcr(ctx, canvas.width, canvas.height);
      }
      bitmap.close();
    }
  } catch (err) {
    console.warn("createImageBitmap fallback notice:", err);
  }

  if (!canvas && typeof Image !== "undefined") {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        enhanceForOcr(ctx, canvas.width, canvas.height);
      }
    } catch {
      /* ignore */
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  return canvas ? [canvas] : [];
}

function extractChargeLineItems(lines: TextLine[]): InvoiceLineItem[] {
  const items: InvoiceLineItem[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const parsed = parseChargeLine(line);
    if (!parsed) continue;
    const key = `${parsed.normalizedName || parsed.label}:${parsed.amount}:${parsed.quantity || ""}:${parsed.rate || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(parsed);
  }
  return items;
}

function parseChargeLine(line: TextLine): InvoiceLineItem | null {
  const text = line.text.replace(/\s+/g, " ").trim();
  const amountMatch = text.match(
    /(?:\bR\s*|\bZAR\s*)?(-?\(?\d[\d,\s]*\.\d{2}\)?)(?:\s*R|\s*CR|\s*DR)?\s*$/i,
  );
  if (!amountMatch) return null;

  const amount = parseNum(amountMatch[1]);
  if (!amount) return null;

  const before = text.slice(0, amountMatch.index).trim();
  if (!/[A-Za-z]/.test(before) || /balance\s*brought\s*forward|payment\s*received/i.test(before))
    return null;

  const quantityRate = before.match(
    /([\d,\s]+(?:\.\d+)?)\s*(kva?h?|kwh|kvarh|kw|days?|month)\b(?:\s*(?:@|at)?\s*R?\s*([\d,]+(?:\.\d+)?)(?:\s*\/\s*([A-Za-z]+))?)?/i,
  );

  let label = before;
  let quantity: number | undefined;
  let unit: string | undefined;
  let rate: number | undefined;
  let rateUnit: string | undefined;

  if (quantityRate) {
    quantity = parseNum(quantityRate[1]);
    unit = normalizeUnit(quantityRate[2]);
    rate = parseNum(quantityRate[3]);
    rateUnit = quantityRate[4]
      ? `R/${normalizeUnit(quantityRate[4])}`
      : rate
        ? `R/${unit}`
        : undefined;
    label = before.slice(0, quantityRate.index).trim();
  }

  label = label
    .replace(/^[-–—\s:]+|[-–—\s:]+$/g, "")
    .replace(/\bR\s*[\d,]+(?:\.\d+)?\s*\/\s*[A-Za-z]+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  const normalizedName = normalizeChargeName(label || before);
  if (!normalizedName && !/total\s*charges?|vat|total\s*due/i.test(before)) return null;

  return {
    label: label || before,
    normalizedName,
    quantity: quantity || undefined,
    unit,
    rate: rate || undefined,
    rateUnit,
    amount,
    confidence: line.confidence,
    needsReview: line.confidence < REVIEW_THRESHOLD,
    originalValue: text,
    alternatives: matchingChargeAliases(label || before).filter((v) => v !== normalizedName),
  };
}

function aggregateCharges(items: InvoiceLineItem[]): Record<ChargeKey, number> {
  const totals = Object.fromEntries(Object.keys(CHARGE_LABELS).map((k) => [k, 0])) as Record<
    ChargeKey,
    number
  >;
  for (const item of items) {
    const entry = Object.entries(CHARGE_LABELS).find(([, label]) => label === item.normalizedName);
    if (entry)
      totals[entry[0] as ChargeKey] = roundMoney(totals[entry[0] as ChargeKey] + item.amount);
  }
  return totals;
}

function extractMeterReadings(lines: TextLine[]): InvoiceMeterReadingStored[] {
  const readings: InvoiceMeterReadingStored[] = [];
  for (const line of lines) {
    if (
      !/reading|multiplier|meter\s*constant/i.test(line.text) ||
      /demand\s*reading|load\s*factor/i.test(line.text)
    )
      continue;
    const nums =
      line.text
        .match(/\d[\d,\s]*(?:\.\d+)?/g)
        ?.map(parseNum)
        .filter(Boolean) ?? [];
    if (nums.length < 2) continue;
    readings.push({
      label:
        line.text
          .replace(/\d[\d,\s]*(?:\.\d+)?/g, " ")
          .replace(/\s+/g, " ")
          .trim() || "Meter reading",
      previousReading: nums[0],
      currentReading: nums[1],
      multiplier: nums[2],
      meterConstant: nums[3],
      readingDate: line.text.match(
        /\d{4}[-\/]\d{1,2}[-\/]\d{1,2}|\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4}/,
      )?.[0],
      confidence: line.confidence,
      needsReview: line.confidence < REVIEW_THRESHOLD,
    });
  }
  return readings.slice(0, 100);
}

function normalizeChargeName(label: string): string | undefined {
  const simplified = normalizeText(label);
  const hit = CHARGE_ALIASES.find((alias) => alias.test(simplified));
  return hit ? CHARGE_LABELS[hit.key] : undefined;
}

function matchingChargeAliases(label: string): string[] {
  const simplified = normalizeText(label);
  return CHARGE_ALIASES.filter((alias) => alias.test(simplified)).map(
    (alias) => CHARGE_LABELS[alias.key],
  );
}

function findLine(lines: TextLine[], rx: RegExp) {
  for (const line of lines) {
    const match = line.text.match(rx);
    if (match) return { line, match };
  }
  return undefined;
}

function extractCustomer(lines: TextLine[]) {
  // 1. Check for explicit Customer / Client / Billed To label
  for (const l of lines) {
    const labeled = l.text.match(/(?:customer(?:\s+name)?|client(?:\s+name)?|consumer|billed\s*to|account\s*name)\s*[:=]\s*([A-Za-z0-9 &.,'()-]{3,60})/i);
    if (labeled && !/eskom|vat|tax\s*invoice/i.test(labeled[1])) {
      const clean = labeled[1]
        .replace(/\s*(?:Tj|TJ|ET|BT)\b/g, "")
        .replace(/[)\]]+$/, "")
        .replace(/^[(\[]+/, "")
        .replace(/\s+/g, " ")
        .trim();
      return {
        name: clean,
        address: "",
        raw: clean,
        confidence: l.confidence || 95,
      };
    }
  }

  // 2. Check for company suffix keywords
  const idx = lines.findIndex(
    (l) =>
      /\b(PTY|LTD|MINE|MUNICIPALITY|CC|TRUST|PROPRIETARY|IMPALA|MILLENNIUM|HOLDINGS|ENTERPRISE|SERVICES|SMELTER)\b/i.test(l.text) &&
      !/eskom|vat|tax|bank|remit/i.test(l.text),
  );
  if (idx >= 0) {
    const name = lines[idx].text.replace(/\s+/g, " ").trim();
    const address = lines
      .slice(idx + 1, idx + 5)
      .map((l) => l.text)
      .filter((l) => !/account|consumption|tariff|invoice|billing|premise|date|vat/i.test(l))
      .join(", ");
    return {
      name,
      address,
      raw: [name, address].filter(Boolean).join(" · "),
      confidence: lines[idx].confidence,
    };
  }

  // 3. Fallback: inspect top 8 non-Eskom lines
  for (let i = 0; i < Math.min(8, lines.length); i++) {
    const t = lines[i].text.trim();
    if (
      t.length >= 4 &&
      t.length <= 50 &&
      !/eskom|tax\s*invoice|vat|page|statement|account\s*(?:no|number)|date|total/i.test(t) &&
      !/^[0-9\s:/-]+$/.test(t)
    ) {
      return {
        name: t,
        address: "",
        raw: t,
        confidence: 85,
      };
    }
  }

  return { name: "", address: "", raw: "", confidence: 0 };
}

function inferTariff(norm: string) {
  return (
    [
      "Megaflex Diversity",
      "Megaflex Gen",
      "Megaflex",
      "Miniflex",
      "Nightsave",
      "Ruraflex",
      "Municflex",
      "Businessrate",
    ].find((k) => new RegExp(k, "i").test(norm)) || ""
  );
}

function normalizeInvoicePeriodDate(value: string): string {
  const parts = value.split(/[-/]/);
  const [year, month, day] = parts[0].length === 4 ? parts : [parts[2], parts[1], parts[0]];
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : "";
}

function parseNum(s: string | undefined): number {
  if (!s) return 0;
  const neg = /\(|-/.test(s);
  const raw = s.replace(/[^0-9.]/g, "");
  const v = parseFloat(raw);
  return isFinite(v) ? (neg ? -v : v) : 0;
}

// Fixed to handle decimals correctly and prevent stripping
function numberAtEnd(s: string | undefined) {
  return s?.match(/([\d,\s]+(?:\.\d+)?)\s*(?:kwh|kva|kvah|kvarh|%)?\s*$/i)?.[1];
}

function normalizeText(s: string) {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[|]/g, " ")
    .replace(/0ff\s*peak/gi, "off peak")
    .replace(/standerd/gi, "standard")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanOcrLine(line: string) {
  return normalizeText(line)
    .replace(/\bK\s*W\s*H\b/gi, "kWh")
    .replace(/\bK\s*V\s*A\b/gi, "kVA")
    .replace(/\bK\s*V\s*A\s*H\b/gi, "kVAh")
    .trim();
}

function normalizeUnit(unit: string) {
  const u = unit.toLowerCase().replace(/\s+/g, "");
  if (u === "kva") return "kVA";
  if (u === "kvah") return "kVAh";
  if (u === "kwh") return "kWh";
  if (u === "kvarh") return "kVArh";
  if (u === "kw") return "kW";
  return unit;
}

function roundMoney(n: number) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function clampConfidence(n: number) {
  return Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
}

function isImageInvoice(file: File) {
  return /^image\//i.test(file.type) || /\.(png|jpe?g|tiff?|bmp|webp)$/i.test(file.name);
}

function inferFileType(name: string) {
  const ext = name.split(".").pop()?.toLowerCase();
  return ext ? `application/${ext}` : "application/octet-stream";
}

function enhanceForOcr(ctx: CanvasRenderingContext2D, width: number, height: number) {
  // Keep original clean high-resolution canvas colors without destructive binarization
}
