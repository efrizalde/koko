// Spoken turn status on mobile (#37): live thread events, the open thread
// and background ones, spoken through the platform announcement
// (`AccessibilityInfo.announceForAccessibility`), which is silent without a
// screen reader, so the level defaults to status and Settings can change
// it. The level is per device, kept in SecureStore like `diffDisplay.ts`
// and never synced to a computer. What speaks is in `turnAnnounceModel.ts`.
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
  normalizeSpokenStatusLevel,
  serializeSpokenStatusLevel,
  TurnAnnouncer,
  type SpokenStatusLevel,
} from "./turnAnnounceModel";

export type { SpokenStatusLevel } from "./turnAnnounceModel";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.spoken.status";

let level: SpokenStatusLevel = "status";
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: SpokenStatusLevel) {
  level = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => level;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializeSpokenStatusLevel(level)).catch(() => {});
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
      else publish(normalizeSpokenStatusLevel(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

/** The spoken status level and the picker that changes it. */
export function useSpokenStatus() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setSpokenStatus = useCallback((next: SpokenStatusLevel) => {
    if (next === level) return;
    if (!loaded) changedBeforeLoad = true;
    publish(next);
    save();
  }, []);
  return { spokenStatus: current, setSpokenStatus };
}

/** How long steps must stay quiet before the latest one speaks. */
const STEP_QUIET_MS = 1500;

let started = false;
/** Follow live thread events into platform announcements. Called once by the app shell, next to `boot`. */
export function startTurnAnnouncer() {
  if (started) return;
  started = true;
  loadOnce();
  const announcer = new TurnAnnouncer(() => level);
  const startedAt = Date.now();
  const stepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearStep = (threadId: string) => {
    const timer = stepTimers.get(threadId);
    if (timer) clearTimeout(timer);
    stepTimers.delete(threadId);
  };
  const armStep = (threadId: string) => {
    clearStep(threadId);
    stepTimers.set(
      threadId,
      setTimeout(() => {
        stepTimers.delete(threadId);
        const step = announcer.flushStep(threadId);
        if (step && AppState.currentState === "active")
          AccessibilityInfo.announceForAccessibility(step);
      }, STEP_QUIET_MS),
    );
  };
  const handle = (event: ThreadEvent) => {
    // Events reach the announcer while off too, so it can drop a held
    // message instead of speaking it after the level comes back.
    // Replayed history never speaks, and a backgrounded app queues nothing
    // stale for the return.
    if (Date.parse(event.at) < startedAt) return;
    if (AppState.currentState !== "active") return;
    const thread = listedThread(event.thread_id);
    if (!thread) return;
    const lines = announcer.handle(event, {
      title: thread.title,
      background: !isThreadOpen(thread.id),
      silenced: thread.status === "archived" || isSnoozed(thread),
    });
    if (lines.length) AccessibilityInfo.announceForAccessibility(lines.join(" "));
    if (event.kind === "tool_call_started") armStep(event.thread_id);
    else if (event.kind !== "assistant_message_completed") clearStep(event.thread_id);
  };
  onThreadEvent(handle);
  onRemoteThreadEvent(handle);
}
