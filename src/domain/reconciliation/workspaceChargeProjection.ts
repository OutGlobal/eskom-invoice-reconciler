import type { TariffCalculationResult } from "@/domain/tariff/types";
import type { Charge } from "@/lib/reconciliation";

export function chargeDisplayRows(pricing: TariffCalculationResult): Charge[] {
  const items = new Map<string, Charge>();
  for (const item of pricing.items) {
    const code = item.component_code.toUpperCase();
    const label =
      (/OFF.?PEAK/.test(code) && /ENERGY/.test(code) ? "Off-Peak Energy" :
       /STANDARD.*ENERGY|ENERGY.*STANDARD/.test(code) ? "Standard Energy" :
       /PEAK.*ENERGY|ENERGY.*PEAK/.test(code) ? "Peak Energy" :
       /TRANSMISSION|^TX_/.test(code) ? "Transmission Network Charge" :
       /DISTRIBUTION|^DIST_/.test(code) ? "Distribution Network Capacity Charge" :
       /GENERATION|^GEN_/.test(code) ? "Generation Capacity Charge" :
       /NETWORK.*DEMAND/.test(code) ? "Network Demand Charge" :
       /ELECTRIFICATION/.test(code) ? "Electrification & Rural Subsidy" :
       /AFFORDABILITY/.test(code) ? "Affordability Subsidy" :
       /ANCILLARY/.test(code) ? "Ancillary Service Charge" :
       /LEGACY/.test(code) ? "Legacy Charge" :
       /ADMIN/.test(code) ? "Administration Charge" :
       /CONNECTION/.test(code) ? "Connection Charge" :
       /SERVICE/.test(code) ? "Service Charge" :
       item.component_name);
    const prev = items.get(label);
    const amount = item.amount_zar.toNumber();
    if (prev) {
      prev.amount = Number((prev.amount + amount).toFixed(2));
      prev.quantity += item.quantity.toNumber();
      if (prev.rate !== item.rate.toNumber()) { prev.rate = 0; prev.rateUnit = "Mixed rates"; }
    } else items.set(label, { label, amount, rate: item.rate.toNumber(), rateUnit: item.unit,
      quantity: item.quantity.toNumber(), qtyUnit: item.unit, basis: item.audit_step.rule_applied,
      group: /ENERGY/.test(code) ? "energy" : /DEMAND/.test(code) ? "demand" : "fixed" });
  }
  return [...items.values(), { label: "VAT", amount: pricing.vat_amount.toNumber(), group: "tax",
    rate: 0, rateUnit: "", quantity: 0, qtyUnit: "", basis: "Applicable tariff taxes" },
    { label: "Total Charges", amount: pricing.total_inc_vat.toNumber(), group: "tax",
      rate: 0, rateUnit: "", quantity: 0, qtyUnit: "", basis: "Engine total including any applicable taxes" }];
}
