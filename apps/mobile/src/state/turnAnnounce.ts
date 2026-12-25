// Spoken turn status on mobile (#37): live thread events, the open thread
// and background ones, spoken through the platform announcement
// (`AccessibilityInfo.announceForAccessibility`), which is silent without a
// screen reader, so the choice defaults on and Settings can turn it off.
// The choice is per device, kept in SecureStore like `diffDisplay.ts` and
// never synced to a computer. What speaks is in `turnAnnounceModel.ts`.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState, Platform } from "react-native";
import { isSnoozed } from "../../../../packages/koko-client/src/snooze";
import type { ThreadEvent } from "../../../../packages/koko-client/src/types";
import {
  isThreadOpen,
  listedThread,
  onRemoteThreadEvent,
  onThreadEvent,
} from "./runtime";
import {
  normalizeSpokenStatus,
  serializeSpokenStatus,
  spokenStatusLine,
} from "./turnAnnounceModel";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.spoken.status";

let enabled = true;
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: boolean) {
  enabled = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => enabled;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializeSpokenStatus(enabled)).catch(() => {});
  }
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      // A change that raced the load wins; write it back over the stale read.
      if (changedBeforeLoad) save();
      else publish(normalizeSpokenStatus(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

/** The spoken status choice and the switch that flips it. */
export function useSpokenStatus() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setSpokenStatus = useCallback((next: boolean) => {
    if (next === enabled) return;
    if (!loaded) changedBeforeLoad = true;
    publish(next);
    save();
  }, []);
  return { spokenStatus: current, setSpokenStatus };
}

let started = false;
/** Follow live thread events into platform announcements. Called once by the app shell, next to `boot`. */
export function startTurnAnnouncer() {
  if (started) return;
  started = true;
  loadOnce();
  const startedAt = Date.now();
  const handle = (event: ThreadEvent) => {
    if (!enabled) return;
    // Replayed history never speaks, and a backgrounded app queues nothing
    // stale for the return.
    if (Date.parse(event.at) < startedAt) return;
    if (AppState.currentState !== "active") return;
    const thread = listedThread(event.thread_id);
    if (!thread) return;
    const line = spokenStatusLine(event, {
      title: thread.title,
      background: !isThreadOpen(thread.id),
      silenced: thread.status === "archived" || isSnoozed(thread),
    });
    if (line) AccessibilityInfo.announceForAccessibility(line);
  };
  onThreadEvent(handle);
  onRemoteThreadEvent(handle);
}
