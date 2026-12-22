// The phone bottom bar's collapsed state, driven by the feed's scroll
// direction. A tiny external store so the bar and the screen that owns the
// scrollable feed stay in sync without threading props through the navigator.
import { useSyncExternalStore } from "react";

let collapsed = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => collapsed;

/** Collapse the dock to Home + Search (true) or restore every slot (false). */
export function setActivityDockCollapsed(next: boolean) {
  if (collapsed === next) return;
  collapsed = next;
  listeners.forEach((listener) => listener());
}

export function useActivityDockCollapsed(): boolean {
  return useSyncExternalStore(subscribe, read, read);
}

const homeListeners = new Set<() => void>();
export function subscribeActivityHome(listener: () => void) {
  homeListeners.add(listener);
  return () => { homeListeners.delete(listener); };
}

export function requestActivityHome() {
  homeListeners.forEach(listener => listener());
}
