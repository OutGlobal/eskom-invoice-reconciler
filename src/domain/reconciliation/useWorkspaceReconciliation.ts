import { useSyncExternalStore } from "react";
import { useApp } from "@/lib/store";
import { TariffStorageService } from "@/domain/tariff/tariffStorageService";
import { runAutomaticReconciliation, type AutoReconciliationOutcome } from "./autoReconciliationRunner";

let previous: { invoice: ReturnType<typeof useApp.getState>["invoice"]; rows: ReturnType<typeof useApp.getState>["rows"]; tariffRevision: number; result: AutoReconciliationOutcome } | undefined;
let revision = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  const unsub = useApp.subscribe(listener);
  listeners.add(listener);
  return () => { listeners.delete(listener); unsub(); };
};
function snapshot(): AutoReconciliationOutcome {
  const { invoice, rows } = useApp.getState();
  if (previous?.invoice === invoice && previous.rows === rows && previous.tariffRevision === revision) return previous.result;
  const result = runAutomaticReconciliation(invoice, rows);
  previous = { invoice, rows, tariffRevision: revision, result };
  return result;
}
export function refreshWorkspaceReconciliation(): AutoReconciliationOutcome {
  revision++;
  const result = snapshot();
  for (const listener of listeners) listener();
  return result;
}
export function useWorkspaceReconciliation(): AutoReconciliationOutcome {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export async function hydrateWorkspaceTariffs(): Promise<void> {
  if (await TariffStorageService.hydrateFromLocal()) refreshWorkspaceReconciliation();
}
