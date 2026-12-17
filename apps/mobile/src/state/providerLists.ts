// Reading each machine's provider list (`providers.list` there) into the catalog store
// (`providerCatalog.ts`), kept apart from the hooks that present them so the machine target can
// weigh candidates without an import cycle. A failed read keeps the last list, fresh or cached.
import { useSyncExternalStore } from "react";
import type { MachineId } from "../../../../packages/koko-client/src/types";
import { createProviderFollowUp, followProviderRefresh, type ProviderFollowUp } from "../../../../packages/koko-client/src/providerFollowUp";
import { providersToken, providersVersion, rememberProviders, subscribeProviders } from "./providerCatalog";
import { machineHub } from "./runtime";

export { hasFreshProviders, providersList, rememberProviders } from "./providerCatalog";

const loading = new Map<MachineId, Promise<void>>();
/** Re-reads that converge a seeded catalog answer (#478) to the fresh one, per machine. */
const followUps = new Map<MachineId, ProviderFollowUp>();

export function loadProviders(machineId: MachineId, force = false): Promise<void> {
  const running = loading.get(machineId);
  if (running && !force) return running;
  const token = providersToken(machineId);
  const request = (async () => {
    try {
      const result = await machineHub().clientFor(machineId).call("providers.list", force ? { force_refresh: true } : {});
      rememberProviders(machineId, result.providers, token);
      let followUp = followUps.get(machineId);
      if (!followUp) { followUp = createProviderFollowUp(); followUps.set(machineId, followUp); }
      followProviderRefresh(followUp, result.refreshing, () => void loadProviders(machineId));
    } catch {
      // An away machine keeps the list it last answered, on disk if not this launch.
    }
  })().finally(() => {
    if (loading.get(machineId) === request) loading.delete(machineId);
  });
  loading.set(machineId, request);
  return request;
}

/** Bumped whenever a machine's provider list lands or is forgotten. */
export function useProvidersVersion(): number {
  return useSyncExternalStore(subscribeProviders, providersVersion, providersVersion);
}
