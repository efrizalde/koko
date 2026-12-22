import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { startForegroundInterval } from "./foregroundClock";

/**
 * The current time, refreshed every `periodMs` while the app is in the
 * foreground and not at all in the background. Returning to the foreground
 * refreshes at once. A null period keeps the last value and runs no timer.
 */
export function useForegroundNow(periodMs: number | null): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!periodMs) return;
    setNow(Date.now());
    return startForegroundInterval(periodMs, () => setNow(Date.now()), AppState);
  }, [periodMs]);
  return now;
}
