// Each machine's provider list as last read, in memory and in the bounded per-machine list cache
// (`listCache.ts`, #650), apart from the hooks that present them and from `runtime.ts` so removing
// a machine can forget its catalog without an import cycle. A list served from disk is a pending
// choice only: it keeps names, models and efforts visible while the machine is away, but it is
// not fresh, so nothing that weighs or sends to a machine may treat it as an answer. The first
// fresh read replaces it in memory and on disk.
import type { MachineId, ProviderStatus } from "../../../../packages/koko-client/src/types";
import { listCache } from "./listCache";
import { cachedProviders, providersForCache } from "./providerCatalogModel";

const lists = new Map<MachineId, ProviderStatus[]>();
/** Machines whose in-memory list came from the machine this launch, not from disk. */
const fresh = new Set<MachineId>();
const listeners = new Set<() => void>();
let version = 0;
/** Bumped when a machine is forgotten, so a read still in flight cannot resurrect its catalog. */
let epoch = 0;
const generations = new Map<MachineId, number>();

export function providersChanged() {
  version++;
  listeners.forEach((fn) => fn());
}

export const providersVersion = () => version;
export function subscribeProviders(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The token a read carries; forgetting the machine (or every machine) invalidates it. */
export const providersToken = (machineId: MachineId) => `${epoch}:${generations.get(machineId) ?? 0}`;

/**
 * Remember a list the machine just answered, in memory and on disk. A read that started before
 * the machine was forgotten carries a stale token and is dropped instead of resurrecting it.
 */
export function rememberProviders(machineId: MachineId, providers: ProviderStatus[], token?: string) {
  if (token !== undefined && token !== providersToken(machineId)) return;
  if (lists.get(machineId) === providers && fresh.has(machineId)) return;
  lists.set(machineId, providers);
  fresh.add(machineId);
  listCache().put(machineId, "providers", providersForCache(providers));
  providersChanged();
}

/**
 * A machine's provider list: the fresh one when it has answered this launch, else the last one
 * read in a previous launch, else `undefined`. Disk lists are memoized until a fresh read or a
 * forget replaces them; an unreadable saved list is treated as none, never served half-parsed.
 */
export function providersList(machineId: MachineId): ProviderStatus[] | undefined {
  const known = lists.get(machineId);
  if (known) return known;
  const cached = cachedProviders(listCache().get(machineId, "providers"));
  if (!cached) return undefined;
  lists.set(machineId, cached);
  return cached;
}

/** Whether the machine itself answered this launch; a disk list alone never counts. */
export const hasFreshProviders = (machineId: MachineId) => fresh.has(machineId);

/** A machine left this phone: its catalog goes from memory too (the disk wipe is `listCache`'s). */
export function forgetProviders(machineId: MachineId) {
  generations.set(machineId, (generations.get(machineId) ?? 0) + 1);
  if (!lists.delete(machineId) && !fresh.delete(machineId)) return;
  fresh.delete(machineId);
  providersChanged();
}

/** Every machine's catalog goes (the all-caches wipe); in-flight reads are invalidated with it. */
export function forgetAllProviders() {
  epoch++;
  if (!lists.size && !fresh.size) return;
  lists.clear();
  fresh.clear();
  providersChanged();
}
