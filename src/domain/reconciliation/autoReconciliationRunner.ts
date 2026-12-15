import { hasVerifiableMeter } from "./workspaceMeterRows";
/**
 * Shared automatic reconciliation runner.
 *
 * Builds the authoritative reconciliation input from the currently loaded
 * invoice and interval telemetry, then executes the deterministic engine.
 * Used by the reconciliation workspace and immediately after an upload so a
 * reconciliation result exists without any manual action.
 */
import Decimal from "decimal.js-light";
import { computeTotals } from "@/lib/reconciliation";
import { billingPeriodWindow } from "./billingPeriodWindow";
import {
  DeterministicReconciliationEngine,
  DEFAULT_TOLERANCE_CONFIG,
} from "./reconciliationEngine";
import type { AuthoritativeReconciliationPayload, ToleranceConfig } from "./types";
import { TariffStorageService } from "@/domain/tariff/tariffStorageService";
import type { StatisticalTouPeriod } from "@/domain/invoice/spreadsheetInvoiceExtractor";
import type { InvoiceData } from "@/lib/store";
import type { Measurement } from "@/lib/parseMeter";
import { TouScheduleEngine } from "@/domain/tariff/touScheduleEngine";
import type { TariffVersionDefinition, TariffCalculationResult } from "@/domain/tariff/types";
import { DeterministicTariffEngine } from "@/domain/tariff/deterministicEngine";
import type { Charge } from "@/lib/reconciliation";
import { chargeDisplayRows } from "./workspaceChargeProjection";
import { PowerFactorEngine } from "./powerFactorEngine";
import { ALL_PRODUCTION_TARIFF_FIXTURES } from "@/domain/tariff/tariffFixtures";

export type AutoReconciliationStatus =
  "COMPLETED" | "AWAITING_INVOICE" | "AWAITING_METER_DATA" | "AWAITING_TARIFF" | "REVIEW_REQUIRED" | "FAILED";

export interface AutoReconciliationOutcome {
  status: AutoReconciliationStatus;
  message: string;
  payload: AuthoritativeReconciliationPayload | null;
  rows?: Measurement[];
  totals?: ReturnType<typeof computeTotals>;
  charges?: Charge[];
  settlementReady?: boolean;
  measuredCoveragePct?: number;
  tariffEffectiveFrom?: string;
}

export function runAutomaticReconciliation(
  invoice: Partial<InvoiceData> | null | undefined,
  rows: Measurement[] | null | undefined,
  tolerance: ToleranceConfig = DEFAULT_TOLERANCE_CONFIG,
): AutoReconciliationOutcome {
  if (!invoice || !(invoice.invoiceNumber || invoice.invoiceNo || invoice.accountNumber)) {
    return {
      status: "AWAITING_INVOICE",
      message: "Reconciliation is waiting for an invoice to be uploaded.",
      payload: null,
    };
  }

  if (invoice.requiresBilledInvoice) {
    return {
      status: "AWAITING_INVOICE",
      message: "Upload the utility invoice to verify billed charges for this statistical TOU period.",
      payload: null,
    };
  }

  if (!rows || rows.length === 0) {
    return {
      status: "AWAITING_METER_DATA",
      message: "Reconciliation is waiting for interval meter data to be uploaded.",
      payload: null,
    };
  }

  const start = invoice.billingPeriodStart ?? "";
  const end = invoice.billingPeriodEnd ?? "";
  const stamp = (day: string) => new Date(`${day}T00:00:00+02:00`).getTime();
  const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
  const first = stamp(start);
  const last = stamp(end);
  const validDay = (day: string, time: number) => dayPattern.test(day) && Number.isFinite(time) &&
    new Date(time + 7_200_000).toISOString().slice(0, 10) === day;
  if (!validDay(start, first) || !validDay(end, last) || last < first) {
    return { status: "REVIEW_REQUIRED", message: "Confirm the invoice's billing start and end dates before reconciling.", payload: null };
  }

  const normalizeId = (value?: string) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const expectedMeter = normalizeId(invoice.meterNumber);
  const expectedAccount = normalizeId(invoice.accountNumber);
  const knownMeter = (id?: string) => hasVerifiableMeter(id) ? normalizeId(id) : "";
  const confirmedDataset = invoice.confirmedMeterDatasetId;
  const inPeriod = billingPeriodWindow(start, end);
  const candidates = rows.map((row) => {
    const alignment = (confirmedDataset && row.datasetId === confirmedDataset ? invoice.confirmedMeterDatasetAlignment : undefined) ?? row.timestampAlignment;
    const recorded = new Date(row.ts).getTime();
    return { ...row, ts: new Date(recorded - (alignment === "end" ? (row.intervalMinutes ?? 30) * 60_000 : 0)) };
  }).filter((row) =>
    inPeriod(row.ts.getTime()) && Number.isFinite(row.kW) && Number.isFinite(row.kVA) &&
      Number.isFinite(row.intervalMinutes ?? 30) && (row.intervalMinutes ?? 30) > 0,
  );
  const hasIdentifiedMeters = candidates.some((row) => Boolean(knownMeter(row.meterId)));
  const matching = candidates.filter((row) => {
    if (row.accountNumber && expectedAccount && normalizeId(row.accountNumber) !== expectedAccount) return false;
    const sourceMeter = knownMeter(row.meterId);
    if (sourceMeter) return Boolean(expectedMeter) && sourceMeter === expectedMeter;
    if (confirmedDataset) return Boolean(expectedMeter) && row.datasetId === confirmedDataset;
    return !hasIdentifiedMeters;
  });
  const matchedMeter = Boolean(expectedMeter) && matching.every((row) =>
    knownMeter(row.meterId) === expectedMeter || Boolean(confirmedDataset && row.datasetId === confirmedDataset));
  if (!matching.length) return {
    status: "AWAITING_METER_DATA",
    message: candidates.length
      ? "No interval readings belong to the meter/account on this invoice. Verify the meter ID or upload the matching export."
      : "No valid interval measurements overlap this invoice billing period.",
    payload: null,
  };

  const selected = resolveWorkspaceTariff(invoice, start, end);
  if (!selected.segments.length) return { status: "AWAITING_TARIFF", message: selected.message, payload: null };
  const tariffVersion = selected.segments[0].version;
  const tariffVersionIds = selected.segments.map(({ version }) => TariffStorageService.getVersionKey(version.header.tariff_code, version.header.version));

  try {
    const measured = new Map<number, Measurement>();
    let conflictingReadings = 0;
    for (const row of matching) {
      const key = row.ts.getTime();
      const saved = measured.get(key);
      if (!saved || (saved.estimated && !row.estimated)) measured.set(key, row);
      else if (!saved.estimated && !row.estimated &&
        (saved.kW !== row.kW || saved.kVA !== row.kVA || saved.kVAr !== row.kVAr || saved.intervalMinutes !== row.intervalMinutes)) conflictingReadings++;
    }

    const limit = last + 86_400_000;
    let coveredUntil = first;
    let measuredMilliseconds = 0;
    let hasAmbiguousBand = false;
    let totalReactiveKvarh = new Decimal(0);
    type Season = { total: Decimal; peak: Decimal; standard: Decimal; off_peak: Decimal };
    const bySeason: Record<string, Season> = {};
    const segmentMeasurements = selected.segments.map(() => ({
      rows: [] as Measurement[], reactive: new Decimal(0), seasons: {} as Record<string, Season>,
    }));
    const activeRows = [...measured.values()].sort((a,b) => a.ts.getTime() - b.ts.getTime()).flatMap((row) => {
      const time = row.ts.getTime();
      const segmentIndex = selected.segments.findIndex((segment) => time >= stamp(segment.start) && time < stamp(segment.end) + 86_400_000);
      if (segmentIndex < 0) return [];
      const segment = selected.segments[segmentIndex];
      const versionEnd = stamp(segment.end) + 86_400_000;
      const measuredMinutes = row.intervalMinutes ?? 30;
      if (time + measuredMinutes * 60_000 > versionEnd && versionEnd < limit) hasAmbiguousBand = true;
      // Do not copy energy across a rate-change cutoff. A straddling reading is indicative until reviewed.
      const minutes = Math.min(measuredMinutes, (versionEnd - time) / 60_000);
      if (minutes <= 0) return [];
      const period = TouScheduleEngine.classifyInterval({ startTime: row.ts, endTime: new Date(time + minutes * 60_000) }, segment.version);
      const tou = period.period === "off_peak" ? "offPeak" : period.period === "peak" ? "peak" : "standard";
      if (period.crossesBoundary) hasAmbiguousBand = true;
      const kwh = new Decimal(row.kW).mul(minutes).div(60);
      const bucket = period.period === "peak" || period.period === "standard" ? period.period : "off_peak";
      for (const seasonRecord of [bySeason, segmentMeasurements[segmentIndex].seasons]) {
        const season = seasonRecord[period.season] ??= { total: new Decimal(0), peak: new Decimal(0), standard: new Decimal(0), off_peak: new Decimal(0) };
        season.total = season.total.add(kwh);
        season[bucket] = season[bucket].add(kwh);
      }
      if (!row.estimated) {
        const extent = time + minutes * 60_000;
        if (time < coveredUntil) conflictingReadings++;
        measuredMilliseconds += Math.max(0, extent - Math.max(coveredUntil, time));
        coveredUntil = Math.max(coveredUntil, extent);
      }
      if (Number.isFinite(row.kVAr)) {
        const reactive = new Decimal(row.kVAr).mul(minutes).div(60);
        totalReactiveKvarh = totalReactiveKvarh.add(reactive);
        segmentMeasurements[segmentIndex].reactive = segmentMeasurements[segmentIndex].reactive.add(reactive);
      }
      const allocated = { ...row, tou, intervalMinutes: minutes } as Measurement;
      segmentMeasurements[segmentIndex].rows.push(allocated);
      return [allocated];
    });
    const totals = computeTotals(activeRows, invoice.nmd || 0);
    const pfRecord = PowerFactorEngine.calculatePowerFactor({ kWh: totals.totalKWh, kVArh: totalReactiveKvarh });

    const needsSplit = selected.segments.length > 1;
    const unverifiedProration = needsSplit && selected.segments.some(({ version }) =>
      version.components.some((component) => {
        const fixed = component.fixed_charge_config;
        const description = `${component.component_type} ${component.unit_of_measure}`;
        return (Boolean(fixed) || /FIXED|ADMIN|SERVICE|METERING|CONNECTION|per.month|R\/month/i.test(description)) &&
          !/R\/day/i.test(component.unit_of_measure) &&
          !(fixed && ["EXACT_DAYS_IN_MONTH", "PRO_RATA_30_DAYS", "DAILY_RATE_MULTIPLIER"].includes(fixed.proration_rule) &&
            !["per_connection", "per_point"].includes(fixed.charge_scope));
      }));
    const pricingBySegment = needsSplit ? selected.segments.map((segment, index) => {
      const measured = segmentMeasurements[index];
      const t = computeTotals(measured.rows, invoice.nmd || 0);
      const factor = PowerFactorEngine.calculatePowerFactor({ kWh: t.totalKWh, kVArh: measured.reactive });
      return DeterministicTariffEngine.calculate({
        billing_start: segment.start,
        billing_end: segment.end,
        meter_id: invoice.meterNumber,
        account_number: invoice.accountNumber,
        notified_maximum_demand_kva: new Decimal(invoice.nmd ?? 0),
        utilised_capacity_kva: new Decimal(t.maxDemandKVA),
        maximum_demand_kva: new Decimal(t.maxDemandKVA),
        active_energy_kwh: new Decimal(t.totalKWh),
        peak_kwh: new Decimal(t.peakKWh),
        standard_kwh: new Decimal(t.standardKWh),
        off_peak_kwh: new Decimal(t.offPeakKWh),
        seasonal_energy_kwh: measured.seasons,
        reactive_energy_kvarh: measured.reactive,
        power_factor: factor.calculated_pf,
      }, segment.version);
    }) : undefined;
    const combinedPricing: TariffCalculationResult | undefined = pricingBySegment?.length ? {
      ...pricingBySegment[0],
      tariff_version: [...new Set(tariffVersionIds)].join(" + "),
      billing_start: start,
      billing_end: end,
      billing_days: pricingBySegment.reduce((total, p) => total + p.billing_days, 0),
      items: pricingBySegment.flatMap((p) => p.items),
      unresolved_items: pricingBySegment.flatMap((p) => p.unresolved_items ?? []),
      audit_trace: pricingBySegment.flatMap((p) => p.audit_trace),
      subtotal_ex_vat: pricingBySegment.reduce((total, p) => total.add(p.subtotal_ex_vat), new Decimal(0)),
      vat_amount: pricingBySegment.reduce((total, p) => total.add(p.vat_amount), new Decimal(0)),
      total_inc_vat: pricingBySegment.reduce((total, p) => total.add(p.total_inc_vat), new Decimal(0)),
      tax_breakdown: undefined,
      rounding_audit: undefined,
    } : undefined;
    const input = {
      invoice_id: invoice.invoiceNumber || invoice.invoiceNo || invoice.accountNumber || "",
      invoice_number: invoice.invoiceNumber || invoice.invoiceNo || invoice.accountNumber || "",
      account_number: invoice.accountNumber || "",
      billing_start: invoice.billingPeriodStart || "",
      billing_end: invoice.billingPeriodEnd || "",
      tariff_version: tariffVersion,
      tariff_version_ids: [...new Set(tariffVersionIds)],
      pricing_override: combinedPricing,
      notified_maximum_demand_kva: invoice.nmd == null ? undefined : new Decimal(invoice.nmd),
      seasonal_energy_kwh: bySeason,

      billed_peak_kwh: new Decimal(invoice.peakKWh || 0),
      billed_standard_kwh: new Decimal(invoice.standardKWh || 0),
      billed_off_peak_kwh: new Decimal(invoice.offPeakKWh || 0),
      billed_total_kwh: new Decimal(invoice.totalKWh || 0),
      billed_maximum_demand_kva: new Decimal(invoice.maxDemandKVA || 0),
      billed_ratcheted_demand_kva: new Decimal(invoice.simMaxDemand ?? invoice.maxDemandKVA ?? 0),
      billed_reactive_energy_kvarh: new Decimal(invoice.reactiveTotal ?? invoice.reactive ?? 0),
      billed_energy_charges_zar: new Decimal(
        invoice.energyCharges ??
          (invoice.peakEnergyCharge || 0) +
            (invoice.standardEnergyCharge || 0) +
            (invoice.offPeakEnergyCharge || 0),
      ),
      billed_demand_charges_zar: new Decimal(invoice.networkDemandCharge || 0),
      billed_network_charges_zar: new Decimal(
        (invoice.transmissionNetworkCharge || 0) + (invoice.networkCapacityCharge || 0),
      ),
      billed_service_charges_zar: new Decimal(invoice.serviceCharge || 0),
      billed_ancillary_charges_zar: new Decimal(invoice.ancillary || 0),
      billed_vat_zar: new Decimal(invoice.vat || 0),
      billed_total_invoice_zar: new Decimal(invoice.totalInclVat || invoice.invoiceTotal || 0),

      // Derived Calculated Telemetry Determinants
      calc_peak_kwh: new Decimal(totals.peakKWh),
      calc_standard_kwh: new Decimal(totals.standardKWh),
      calc_off_peak_kwh: new Decimal(totals.offPeakKWh),
      calc_total_kwh: new Decimal(totals.totalKWh),
      calc_maximum_demand_kva: new Decimal(totals.maxDemandKVA),
      calc_ratcheted_demand_kva: new Decimal(totals.maxDemandKVA),
      calc_reactive_energy_kvarh: totalReactiveKvarh,
      calc_power_factor: pfRecord.calculated_pf,
    };

    const payload = DeterministicReconciliationEngine.reconcile(input, tolerance);
    const review = [
      !matchedMeter ? "verify the meter ID or confirm the specific unmatched export" : "",
      measuredMilliseconds < limit - first ? "meter coverage is incomplete" : "",
      conflictingReadings ? "resolve duplicate or overlapping readings" : "",
      hasAmbiguousBand ? "review intervals crossing a tariff time band" : "",
      invoice.extraction?.needsReview || invoice.reconciliationReviewRequired ? "approve the invoice extraction" : "",
      !invoice.nmd ? "verify the contracted maximum demand" : "",
      !(invoice.totalInclVat ?? invoice.invoiceTotal) ? "verify the billed invoice total" : "",
      unverifiedProration ? "verify how fixed charges are prorated at the rate change" : "",
      payload.pricing?.unresolved_items?.length ? "resolve unpriced tariff charges" : "",
    ].filter(Boolean);
    if (review.length) {
      payload.status = "REVIEW_REQUIRED";
      if (payload.classification === "PASS") payload.classification = "WARNING";
    }
    return {
      status: "COMPLETED",
      message: review.length ? `Indicative only: ${review.join("; ")}.` : "Calculated from matched meter data for the complete billing period.",
      payload,
      rows: activeRows,
      totals,
      charges: payload.pricing ? chargeDisplayRows(payload.pricing) : [],
      settlementReady: review.length === 0,
      measuredCoveragePct: Math.min(100, 100 * measuredMilliseconds / (limit - first)),
      tariffEffectiveFrom: tariffVersion.header.effective_date,
    };
  } catch (err: any) {
    return {
      status: "FAILED",
      message: err?.message || "Reconciliation could not be completed for the uploaded documents.",
      payload: null,
    };
  }
}

function resolveWorkspaceTariff(invoice: Partial<InvoiceData>, start: string, end: string): {
  segments: Array<{ start: string; end: string; version: TariffVersionDefinition }>; message: string;
} {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const query = norm(invoice.tariffName ?? "");
  const unique = new Map(ALL_PRODUCTION_TARIFF_FIXTURES.map((v) => [TariffStorageService.getVersionKey(v.header.tariff_code, v.header.version), v]));
  for (const version of TariffStorageService.getAllVersionsSync()) {
    unique.set(TariffStorageService.getVersionKey(version.header.tariff_code, version.header.version), version);
  }
  const kv = Number(invoice.voltage?.match(/([0-9.]+)\s*kv/i)?.[1]);
  const expectedVoltage = Number.isFinite(kv) ? kv > 66 ? "high" : kv >= 1 ? "medium" : "low" : null;
  const familyOptions = [...unique.values()].filter(({ header }) => {
    const code = norm(header.tariff_code);
    const name = norm(header.tariff_name);
    const family = norm(header.tariff_family);
    return Boolean(query) && (code === query || name === query || family === query ||
      ((name.includes(query) || code.includes(query)) && query.includes("diversity"))) &&
      (!expectedVoltage || header.voltage_level === expectedVoltage) &&
      (!header.approval_status || header.approval_status === "approved") &&
      ["active", "approved", "superseded"].includes(header.status);
  });
  const verified = familyOptions.filter((v) => v.tou_schedule.length > 0 &&
    !v.components.some((c) => /proj(?:ection)?[-_ ]/i.test(c.rule_id ?? "")));
  const day = 86_400_000;
  const numberOfDays = Math.round((Date.parse(end) - Date.parse(start)) / day) + 1;
  if (numberOfDays > 370) return { segments: [], message: "Select one billing period no longer than 370 days." };
  const segments: Array<{ start: string; end: string; version: TariffVersionDefinition }> = [];
  for (let i = 0; i < numberOfDays; i++) {
    const date = new Date(Date.parse(start) + i * day).toISOString().slice(0, 10);
    const available = verified.filter((v) => v.header.effective_date <= date &&
      (v.header.expiry_date || "2099-12-31") >= date);
    if (available.length !== 1) return { segments: [], message: available.length
      ? `More than one approved tariff matches on ${date}. Select the exact tariff and voltage class before reconciling.`
      : `No approved tariff matches this invoice’s tariff and voltage on ${date}. Add the applicable schedule before reconciling.` };
    const previous = segments.at(-1);
    const sameMonth = previous?.start.slice(0, 7) === date.slice(0, 7);
    // Split calendar months only if the tariff needs an exact month-length denominator.
    const calendarProration = available[0].components.some((component) =>
      component.fixed_charge_config?.proration_rule === "EXACT_DAYS_IN_MONTH");
    if (previous?.version === available[0] && (sameMonth || !calendarProration)) previous.end = date;
    else segments.push({ start: date, end: date, version: available[0] });
  }
  return { segments, message: "" };
}

/**
 * Maps a single Statistical TOU monthly period into an InvoiceData representation.
 */
export function periodToInvoiceData(period: StatisticalTouPeriod): InvoiceData {
  const invoiceNumber = `${period.accountNumber}-${period.sheetName.replace(/\s+/g, "")}`;
  return {
    requiresBilledInvoice: true,
    accountNumber: period.accountNumber,
    customerName: period.customerName,
    meterNumber: period.feeders.join(", "),
    voltage: period.voltage,
    invoiceNumber,
    invoiceNo: invoiceNumber,
    billingPeriod: period.billingPeriod,
    billingPeriodStart: period.billingStart,
    billingPeriodEnd: period.billingEnd,
    tariffName: period.tariff,
    peakKWh: period.activeEnergy?.peakKwh ?? 0,
    standardKWh: period.activeEnergy?.standardKwh ?? 0,
    offPeakKWh: period.activeEnergy?.offPeakKwh ?? 0,
    totalKWh: period.activeEnergy?.totalKwh ?? 0,
    maxDemandKVA: period.maxDemandKva.total,
    reactiveTotal: period.reactiveEnergy?.totalKvarh ?? 0,
    peakEnergyCharge: period.charges?.peakEnergy ?? 0,
    standardEnergyCharge: period.charges?.standardEnergy ?? 0,
    offPeakEnergyCharge: period.charges?.offPeakEnergy ?? 0,
    networkDemandCharge: period.charges?.networkDemand ?? 0,
    transmissionNetworkCharge: period.charges?.transmissionNetwork ?? 0,
    networkCapacityCharge: period.charges?.networkCapacity ?? 0,
    serviceCharge: (period.charges?.serviceCharge ?? 0) + (period.charges?.administrationCharge ?? 0),
    ancillary: period.charges?.ancillaryService ?? 0,
    vat: period.charges?.vatAmount ?? 0,
    totalInclVat: period.charges?.totalInvoiceAmount ?? 0,
    invoiceTotal: period.charges.subtotalBeforeVat,
  };
}

/**
 * Executes reconciliation across all monthly periods contained in a multi-period workbook.
 */
export function runMultiPeriodReconciliation(
  invoice: Partial<InvoiceData> | null | undefined,
  rows: Measurement[] | null | undefined,
  tolerance: ToleranceConfig = DEFAULT_TOLERANCE_CONFIG,
): Array<{ period: string; outcome: AutoReconciliationOutcome }> {
  if (!invoice?.monthlyPeriods || !Array.isArray(invoice.monthlyPeriods) || invoice.monthlyPeriods.length === 0) {
    return [{ period: "Primary", outcome: runAutomaticReconciliation(invoice, rows, tolerance) }];
  }

  return invoice.monthlyPeriods.map((p) => {
    const periodInvoice = periodToInvoiceData(p);
    return {
      period: p.sheetName,
      outcome: runAutomaticReconciliation(periodInvoice, rows, tolerance),
    };
  });
}

