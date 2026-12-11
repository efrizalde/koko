// The per-client balancing setting for new threads (issue #268), kept across launches like the
// machine picks (`state/machineTarget.ts`): whether balancing is on, and a weight per machine.
// This phone's choice only; other clients keep their own.
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { NO_BALANCING, type BalancePrefs, type MachineWeight } from "../../../../packages/koko-client/src/machineBalance";
import type { MachineId } from "../../../../packages/koko-client/src/types";

const file = () => new File(Paths.document, "koko-machine-balance.json");
function readPrefs(): BalancePrefs {
  if (Platform.OS === "web") return NO_BALANCING;
  try {
    const f = file();
    if (!f.exists) return NO_BALANCING;
    const value = JSON.parse(f.textSync()) as Partial<BalancePrefs> | null;
    if (!value || typeof value !== "object") return NO_BALANCING;
    const weights: BalancePrefs["weights"] = {};
    for (const [id, weight] of Object.entries(value.weights ?? {})) {
      if (weight === "prefer" || weight === "normal" || weight === "less" || weight === "manual") weights[id] = weight;
    }
    return { enabled: value.enabled === true, weights };
  } catch {
    return NO_BALANCING;
  }
}
let prefs: BalancePrefs = readPrefs();
const listeners = new Set<() => void>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;

function write(next: BalancePrefs) {
  prefs = next;
  listeners.forEach((fn) => fn());
  if (Platform.OS === "web") return;
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    try {
      const f = file();
      if (!f.exists) f.create();
      f.writeSync(JSON.stringify(prefs));
    } catch {
      // The setting is a convenience; the next change writes it again.
    }
  }, 400);
}

export function setBalancingEnabled(enabled: boolean) {
  write({ ...prefs, enabled });
}

export function setMachineWeight(machineId: MachineId, weight: MachineWeight) {
  const weights = { ...prefs.weights };
  if (weight === "normal") delete weights[machineId];
  else weights[machineId] = weight;
  write({ ...prefs, weights });
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const readSnapshot = () => prefs;

export function useBalancePrefs(): BalancePrefs {
  return useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
}
