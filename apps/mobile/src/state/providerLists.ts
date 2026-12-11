// Each machine's provider list as last read (`providers.list` there), kept apart from the hooks
// that present them so the machine target can weigh candidates without an import cycle.
import { useSyncExternalStore } from "react";
import type { MachineId, ProviderStatus } from "../../../../packages/koko-client/src/types";
import { machineHub } from "./runtime";

const lists = new Map<MachineId, ProviderStatus[]>();
const loading = new Map<MachineId, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;
export function providersChanged() {
  version++;
  listeners.forEach((fn) => fn());
}

export function loadProviders(machineId: MachineId, force = false): Promise<void> {
  const running = loading.get(machineId);
  if (running && !force) return running;
  const request = (async () => {
    try {
      const result = await machineHub().clientFor(machineId).call("providers.list", force ? { force_refresh: true } : {});
      lists.set(machineId, result.providers);
      providersChanged();
    } catch {
      // An away machine keeps the list it last answered.
    }
  })().finally(() => {
    if (loading.get(machineId) === request) loading.delete(machineId);
  });
  loading.set(machineId, request);
  return request;
}

/** A machine's provider list as last read, or `undefined` when it has not answered this launch. */
export const providersList = (machineId: MachineId): ProviderStatus[] | undefined => lists.get(machineId);

/** Remember a list read elsewhere (the primary's own refresh) as that machine's. */
export function rememberProviders(machineId: MachineId, providers: ProviderStatus[]) {
  if (lists.get(machineId) === providers) return;
  lists.set(machineId, providers);
  providersChanged();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** Bumped whenever a machine's provider list lands. */
export function useProvidersVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
