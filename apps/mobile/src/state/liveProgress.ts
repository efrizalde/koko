// The phone's live-progress ordering (#658): one tracker fed by the primary
// computer's event stream and every other machine's (`runtime.ts`), keyed per
// machine so identical thread ids never collide. Lists resolve a thread's
// owner through `machineOfThread`; with one machine that is undefined and the
// primary key stands in.
import { useSyncExternalStore } from "react";
import {
  LiveProgress,
  type LiveProgressOf,
} from "../../../../packages/koko-client/src/liveProgress";
import type { MachineId, ThreadEvent } from "../../../../packages/koko-client/src/types";

export const liveProgress = new LiveProgress();

let primaryMachineId: MachineId | undefined;

// The primary's events key under a sentinel, not its machine id: that id can
// be a stand-in the daemon replaces once it answers, which would orphan them.
const PRIMARY_KEY = "\u0000primary";

/** The computer the phone is at, by the id the lists know it under. */
export function setPrimaryMachineId(machineId: MachineId | undefined) {
  primaryMachineId = machineId;
}

/** Fold one event from the primary computer's stream. */
export function notePrimaryLiveEvent(event: ThreadEvent) {
  liveProgress.note(PRIMARY_KEY, event);
}

/** The primary disconnected: its live values clear back to persisted times. */
export function clearPrimaryLive() {
  liveProgress.clearMachine(PRIMARY_KEY);
}

/** Fold one event from `machineId`'s stream into the ordering timestamps. */
export function noteLiveEvent(machineId: MachineId, event: ThreadEvent) {
  liveProgress.note(machineId, event);
}

/** A machine disconnected: its live values clear back to persisted times. */
export function clearLiveMachine(machineId: MachineId) {
  liveProgress.clearMachine(machineId);
}

/** The resolver list ordering reads: a thread's owner keys its live value. */
export function progressOfLists(lists: {
  machineOfThread(threadId: string): { machineId: MachineId } | undefined;
}): LiveProgressOf {
  return (thread) => {
    const owner = lists.machineOfThread(thread.id)?.machineId;
    return liveProgress.get(owner && owner !== primaryMachineId ? owner : PRIMARY_KEY, thread.id);
  };
}

/** Re-render when an ordering timestamp advances or clears (throttled in the tracker). */
export function useLiveProgressVersion(): number {
  return useSyncExternalStore(
    (listener) => liveProgress.subscribe(listener),
    () => liveProgress.version,
    () => liveProgress.version,
  );
}
