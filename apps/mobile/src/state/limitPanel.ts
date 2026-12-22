// Whether the limit/waiting panel above the composer is showing for a thread,
// so the transcript can suppress its duplicate trailing error card.
import { useSyncExternalStore } from "react";

const active = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export function setLimitPanelActive(threadId: string, on: boolean) {
  if (on === active.has(threadId)) return;
  if (on) active.add(threadId);
  else active.delete(threadId);
  notify();
}

export function useLimitPanelActive(threadId: string): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => active.has(threadId),
    () => active.has(threadId),
  );
}
