import { useEffect, useState } from "react";
import { Platform } from "react-native";
import {
  initialPageSettled,
  nextPageSettled,
  PUSH_DURATION_MS,
  type PushArrival,
} from "./pushModel";

/**
 * True once a pushed page has landed. Android only: iOS keeps its native
 * push, and an instant arrival starts settled. Settling is one-way, so a
 * back swipe during the slide never folds deferred work back down, and a
 * page replaced or backed out of mid-slide takes its timer with it, so the
 * page under it is never held in a covered pose.
 */
export function usePageSettled(arrival: PushArrival = "push"): boolean {
  const [settled, setSettled] = useState(
    () => Platform.OS !== "android" || initialPageSettled(arrival),
  );
  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(
      () => setSettled((value) => nextPageSettled(value, "landed")),
      PUSH_DURATION_MS,
    );
    return () => clearTimeout(timer);
  }, [settled]);
  return settled;
}
