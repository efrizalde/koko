import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { useNavigation, type NativeStackNavigationProp } from "expo-router";
import { useReducedMotion } from "react-native-reanimated";
import {
  initialPageSettled,
  nextPageSettled,
  pageSettleEventForTransition,
  pushDurationMs,
  type PushArrival,
} from "./pushModel";

/**
 * True once a pushed page has landed. Android only: iOS keeps its native
 * push, and an instant arrival starts settled. The stack's own transition
 * end settles the page, so deferred work waits for the real slide, not a
 * timer started at mount. The timer stays as a fallback for a transition
 * that never reports, and it matches the reduced fade when Reduce Motion
 * is on. Settling is one-way, so a back swipe during the slide never folds
 * deferred work back down, and a page replaced or backed out of mid-slide
 * takes its timer with it, so the page under it is never held in a covered
 * pose.
 */
export function usePageSettled(arrival: PushArrival = "push"): boolean {
  const navigation =
    useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const reduced = useReducedMotion();
  const [settled, setSettled] = useState(
    () => Platform.OS !== "android" || initialPageSettled(arrival),
  );
  useEffect(() => {
    if (settled) return;
    const settle = (closing: boolean) =>
      setSettled((value) =>
        nextPageSettled(value, pageSettleEventForTransition(closing)),
      );
    const unsubscribe = navigation.addListener("transitionEnd", (event) =>
      settle(event.data.closing),
    );
    const timer = setTimeout(() => settle(false), pushDurationMs(reduced));
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [settled, navigation, reduced]);
  return settled;
}
