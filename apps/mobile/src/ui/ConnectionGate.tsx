import { router, useIsFocused, type Stack } from "expo-router";
import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { blocksNavigation, hasMachineAccess, requiresConnection } from "../state/connectionGate";
import { getState, networkClient, useAppValue, useNetworkLive } from "../state/runtime";
import { Busy } from "./Busy";
import { showToast } from "./Toast";

function answering() {
  const { ready, activeId } = getState();
  return hasMachineAccess(ready, activeId, networkClient() !== null);
}

export function useMachineAccess() {
  const ready = useAppValue(s => s.ready);
  const activeId = useAppValue(s => s.activeId);
  const live = useNetworkLive();
  return hasMachineAccess(ready, activeId, live);
}

function promptConnection() {
  showToast("Connect to a computer first.", {
    title: "Connect",
    onPress: () => router.navigate(getState().activeId ? "/machines" : "/connect"),
  }, 3200, true);
}

export function allowEntry(name: string, params?: object) {
  if (!requiresConnection(name, params) || answering()) return true;
  promptConnection();
  return false;
}

// Check the actual route, including the settings category, before any UI or stack changes.
export function allowDestination(href: string | { pathname: string; params?: object }) {
  const path = typeof href === "string" ? href : href.pathname;
  return allowEntry(path === "/" ? "index" : path.replace(/^\//, ""), typeof href === "string" ? undefined : href.params);
}

// Resolve the destination through Expo first. A blocked dock RESET must leave
// the entire stack intact, including the current screen and scroll position.
export const connectionRouter: NonNullable<ComponentProps<typeof Stack>["UNSTABLE_router"]> =
  (original) => ({
    getStateForAction(state, action, options) {
      const result = original.getStateForAction(state, action, options);
      if (!result || typeof result !== "object") return result;
      if (!blocksNavigation(action.type, result.state, answering)) return result;
      queueMicrotask(promptConnection);
      return { state, affectedRouteKey: undefined };
    },
  });

// Cold links can supply initial navigator state without dispatching an action.
// Only gate admission. Never tear down an existing draft on a network drop.
export function ConnectedEntry({ children }: { children: ReactNode }) {
  const ready = useAppValue(s => s.ready);
  const status = useAppValue(s => s.status);
  const activeId = useAppValue(s => s.activeId);
  const live = useNetworkLive();
  const focused = useIsFocused();
  const admitted = useRef<string | null>(null);
  const waiting = !ready || status === "connecting";
  // Keep the current draft during a drop. Back navigation and a change
  // of paired computer must pass admission again.
  const allowed = hasMachineAccess(ready, activeId, live) ||
    (!!activeId && admitted.current === activeId);
  useEffect(() => {
    if (!focused) {
      admitted.current = null;
      return;
    }
    if (allowed) admitted.current = activeId;
    else if (!waiting) {
      router.dismissTo("/");
      promptConnection();
    }
  }, [activeId, allowed, focused, waiting]);
  return allowed ? children : <Busy accessibilityLabel="Connecting" style={{ flex: 1 }} />;
}
