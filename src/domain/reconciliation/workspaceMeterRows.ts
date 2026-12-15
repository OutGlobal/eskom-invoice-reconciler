import { classifyTou } from "@/lib/tariff";
import type { Measurement } from "@/lib/parseMeter";

export function mergeWorkspaceMeterRows(previous: Measurement[], next: Measurement[]): Measurement[] {
  const key = (r: Measurement) => JSON.stringify([
    new Date(r.ts).getTime(), r.meterId, r.accountNumber, r.datasetId, r.kW, r.kVA, r.kVAr, r.intervalMinutes, r.estimated,
  ]);
  return [...new Map([...previous, ...next].map((row) => [key(row), row])).values()];
}

export function hasVerifiableMeter(id?: string): boolean {
  const key = String(id ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return Boolean(key) && !["UNKNOWN", "UNKNOWNMETER", "DEFAULT", "DEFAULTMETER", "METERUNKNOWN", "MTRUNKNOWN", "UNASSIGNED"].includes(key);
}

export function toMeasurement(row: any): Measurement {
  const ts = new Date(row.timestamp_utc ?? row.ts ?? row.timestamp ?? NaN);
  const intervalMinutes = Number(row.interval_minutes ?? row.interval_duration_minutes ?? row.intervalMinutes ?? 30);
  const hours = intervalMinutes / 60;
  const period = String(row.tou ?? row.tou_period ?? "").toLowerCase();
  return {
    ts,
    kW: Number(row.kW ?? row.active_power_kw ?? row.kw ?? (row.kwh != null ? row.kwh / hours : NaN)),
    kVAr: Number(row.kVAr ?? row.kvar ?? (row.reactive_energy_kvarh ?? row.kvarh ?? NaN) / hours),
    kVA: Number(row.kVA ?? row.apparent_power_kva ?? row.kva ?? NaN),
    pf: row.pf ?? row.power_factor ?? 0,
    meterId: row.meter_id ?? row.meterId ?? row.meter_serial,
    accountNumber: row.account_number ?? row.accountNumber,
    tou: period === "peak" || period === "standard" ? period : period ? "offPeak" : classifyTou(ts),
    intervalMinutes,
    timestampAlignment: row.timestampAlignment ?? row.timestamp_alignment,
    estimated: /estimated|invalid|suspect|interpolated/i.test(row.quality_status ?? row.quality_state ?? "") || row.estimated === true,
  };
}
