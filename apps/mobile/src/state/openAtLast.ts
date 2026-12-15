// The per-device "open at your last message" switch (#532), kept across
// launches like the balancing prefs: off by default; on, a cold open anchors
// on the reader's last message when the reply below it is taller than the
// screen. A saved reading place still wins.
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

const file = () => new File(Paths.document, "koko-open-at-last.json");
function read(): boolean {
  if (Platform.OS === "web") return false;
  try {
    const f = file();
    if (!f.exists) return false;
    const value = JSON.parse(f.textSync()) as { enabled?: unknown } | null;
    return value?.enabled === true;
  } catch {
    return false;
  }
}
let enabled = read();
const listeners = new Set<() => void>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;

export function setOpenAtLastMessage(next: boolean) {
  if (next === enabled) return;
  enabled = next;
  listeners.forEach((fn) => fn());
  if (Platform.OS === "web") return;
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    try {
      const f = file();
      if (!f.exists) f.create();
      f.writeSync(JSON.stringify({ enabled }));
    } catch {
      // The setting is a convenience; the next change writes it again.
    }
  }, 400);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => enabled;
export function useOpenAtLastMessage(): boolean {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
