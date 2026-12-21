import { router, type Stack } from "expo-router";
import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { blocksNavigation, requiresConnection } from "../state/connectionGate";
import { homeReach } from "../state/homeReach";
import { getState, machineHub, useAppValue } from "../state/runtime";
import { Busy } from "./Busy";
import { showToast } from "./Toast";

function answering() {
  return homeReach(getState().status, machineHub().view().machines).answering;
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
  const admitted = useRef(false);
  const waiting = !ready || status === "connecting";
  const allowed = admitted.current || (ready && answering());
  useEffect(() => {
    if (allowed) admitted.current = true;
    else if (!waiting) {
      router.dismissTo("/");
      promptConnection();
    }
  }, [allowed, waiting]);
  return allowed ? children : <Busy accessibilityLabel="Connecting" style={{ flex: 1 }} />;
}
