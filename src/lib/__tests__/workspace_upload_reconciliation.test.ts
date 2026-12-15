import { describe, expect, it } from "vitest";
import Decimal from "decimal.js-light";
import { SecureIngestionGateway } from "@/domain/ingestion/secureIngestionGateway";
import { AmrIntervalIngestionEngine } from "@/domain/telemetry/amrIntervalIngestionEngine";
import { runAutomaticReconciliation } from "@/domain/reconciliation/autoReconciliationRunner";
import { toMeasurement, mergeWorkspaceMeterRows } from "@/domain/reconciliation/workspaceMeterRows";
import { TariffStorageService } from "@/domain/tariff/tariffStorageService";
import { ESKOM_MEGAFLEX_2025_2026 } from "@/domain/tariff/tariffFixtures";
import { makeInvoicePdf } from "./fixtures/invoicePdf";

describe("workspace upload-to-reconciliation", () => {
  it("uses matched source intervals and one authoritative total after independent uploads", async () => {
    const file = new File([makeInvoicePdf({ meter: "MTR-481", start: "2026-03-18", end: "2026-03-18", total: "50,000.00" })], "invoice.pdf", { type: "application/pdf" });
    const upload = await SecureIngestionGateway.processUpload(file, file.name, "workspace-fixture");
    expect(upload.success).toBe(true);
    const inv = upload.extractedInvoice!;
    const invoice = { invoiceNumber: inv.invoiceNumber, accountNumber: inv.accountNumber, meterNumber: inv.meterNumber,
      billingPeriodStart: inv.billingStart, billingPeriodEnd: inv.billingEnd, tariffName: "Megaflex",
      voltage: "132 kV", nmd: 150, totalInclVat: inv.totalInvoice };
    expect(runAutomaticReconciliation(invoice, []).status).toBe("AWAITING_METER_DATA");
    const head = "Timestamp,Meter Serial,Active Power kW,Reactive Power kVAr,Apparent Power kVA";
    const records = Array.from({ length: 48 }, (_, i) =>
      `2026-03-18 ${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}:00,MTR-481,100,20,102`);
    const meters = AmrIntervalIngestionEngine.processIntervalStream("meter.csv", [head, ...records].join("\n"));
    expect(meters.success).toBe(true);
    const foreign = toMeasurement({ ...meters.intervals[0], meter_id: "UNRELATED-METER", kW: 99_999 });
    const rows = mergeWorkspaceMeterRows(meters.intervals.map(toMeasurement), [foreign, { ...toMeasurement(meters.intervals[0]), ts: new Date("2026-03-19T00:00:00+02:00") }]);
    const result = runAutomaticReconciliation(invoice, rows);
    expect(result.rows).toHaveLength(48);
    expect(result.totals?.totalKWh).toBe(2400);
    expect(result.totals?.peakKWh).toBe(500);
    expect(result.totals?.standardKWh).toBe(1100);
    expect(result.totals?.offPeakKWh).toBe(800);
    expect(result.payload?.billed_total_zar.toNumber()).toBe(50_000);
    expect(result.charges?.find((entry) => entry.label === "Total Charges")?.amount).toBe(result.payload?.calculated_total_zar.toNumber());
    expect(runAutomaticReconciliation(invoice, rows.filter((r) => r.meterId === "UNRELATED-METER")).payload).toBeNull();
    expect(runAutomaticReconciliation(invoice, rows.slice(1)).settlementReady).toBe(false);
    const mixed = AmrIntervalIngestionEngine.processIntervalStream("mixed.csv",
      [head, records[0], records[0].replace("MTR-481", "MTR-999")].join("\n"));
    expect(mixed.success).toBe(true);
    expect(mixed.intervals.map((row) => row.meter_id).sort()).toEqual(["MTR-481", "MTR-999"]);
  });
  it("allocates a verified, end-stamped export to the preceding interval, including midnight", () => {
    const invoice = { invoiceNumber: "IV", tariffName: "Megaflex", voltage: "132 kV", meterNumber: "MTR-481",
      billingPeriodStart: "2026-03-18", billingPeriodEnd: "2026-03-18", nmd: 12, totalInclVat: 100 };
    const row = (ts: string, datasetId: string) => ({ ts: new Date(ts), datasetId, kW: 10, kVA: 11, kVAr: 2, pf: 0.9, tou: "offPeak" as const, intervalMinutes: 30 });
    const rows = [
      row("2026-03-18T00:00:00+02:00", "confirmed"),
      row("2026-03-19T00:00:00+02:00", "confirmed"),
      row("2026-03-18T12:00:00+02:00", "different"),
    ];
    const result = runAutomaticReconciliation({ ...invoice, confirmedMeterDatasetId: "confirmed", confirmedMeterDatasetAlignment: "end" }, rows);
    expect(result.rows?.map((r) => r.ts.toISOString())).toEqual(["2026-03-18T21:30:00.000Z"]);
    expect(result.totals?.totalKWh).toBe(5);
    expect(result.settlementReady).toBe(false);
  });
  it("prices intervals on either side of a verified rate change without using a projected tariff", () => {
    const fixture = (version: string, start: string, end: string, rate: string) => ({
      ...ESKOM_MEGAFLEX_2025_2026,
      header: { ...ESKOM_MEGAFLEX_2025_2026.header, tariff_code: "TEST-VERSIONED", tariff_name: "Test Versioned",
        tariff_family: "custom" as const, status: "approved" as const, approval_status: "approved" as const,
        effective_date: start, expiry_date: end, version, vat_treatment: "zero_rated" as const },
      components: [{ ...ESKOM_MEGAFLEX_2025_2026.components[0], component_type: "ACTIVE_ENERGY" as const,
        component_code: "FLAT_ENERGY", component_name: "Flat Energy", rate_value: new Decimal(rate), unit_of_measure: "R/kWh", season: "all" as const, tou_period: "all" as const }],
    });
    TariffStorageService.registerVersion(fixture("1","2026-03-01","2026-03-31","1"));
    TariffStorageService.registerVersion(fixture("2","2026-04-01","2026-04-30","2"));
    const invoice = { invoiceNumber: "IV", tariffName: "Test Versioned", voltage: "132 kV", meterNumber: "MTR-481",
      billingPeriodStart: "2026-03-31", billingPeriodEnd: "2026-04-01", nmd: 12, totalInclVat: 100 };
    const row = (ts: string) => ({ ts: new Date(ts), meterId: "MTR-481", kW: 10, kVA: 11, kVAr: 2, pf: 0.9, tou: "offPeak" as const, intervalMinutes: 30 });
    const rows = [row("2026-03-31T12:00:00+02:00"), row("2026-04-01T12:00:00+02:00")];
    const result = runAutomaticReconciliation(invoice, rows);
    expect(result.payload?.calculated_total_zar.toNumber()).toBe(15);
    expect(result.payload?.pricing?.items.map((item) => item.audit_step.tariff_version)).toEqual(["1","2"]);
    expect(result.settlementReady).toBe(false);
    expect(runAutomaticReconciliation({ ...invoice, tariffName: "Megaflex" }, rows).payload).toBeNull();
  });
});
