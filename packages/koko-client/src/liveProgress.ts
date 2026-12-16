// Live progress ordering (#658, #745): while a thread runs, recent-activity
// order follows the first activity of that run, not only the persisted
// `updated_at` (which a long turn only rewrites in the lists when it ends).
// The first substantive progress raises the thread once; steady streaming
// after that (thinking, output, and tool ticks, completed messages, runtime
// task updates) refreshes the row in place and never reorders it, so two
// threads running at once keep a stable relative order instead of swapping
// places under the pointer on every tick.
//
// Only a real event re-anchors the ordering time: a genuinely new message
// starting or steering the turn, a state change (entering or leaving
// awaiting-approval, a settled turn reopening), or a new run after idle. A
// persisted `updated_at` newer than the anchor also still wins in
// `effectiveUpdatedAt`. The anchor is in-memory only: it never rewrites the
// persisted time, and it clears when the turn stops, the thread leaves the
// running states, or the machine disconnects, so the thread settles back to
// its persisted position and its next run rises once again.
//
// What counts as first activity when the reader joins mid-run (no
// `turn_started` seen): assistant output, tool starts/output/completion,
// runtime-task progress, and thinking deltas past a small step threshold.
// Heartbeat traffic (usage/command notices) never counts. Each anchor uses
// the event's own time, so a replay after reconnect restores the original
// run time instead of stamping "now".
//
// Entries are keyed per machine: identical thread ids on two machines never
// collide. Callers pass the owning machine id (null/undefined for the machine
// the reader is at, when its threads carry no machine id). Every list that
// orders by recent activity (desktop grouped, collapsed, activity, and
// Recents rows; mobile list, shelves, and grouped sections) reads this one
// anchor through `effectiveUpdatedAt`, so the views share one ordering basis.
import type { Thread, ThreadEvent } from "./types.ts";

/** Thinking must accumulate this many characters before it counts as a step. */
export const LIVE_PROGRESS_THINKING_STEP = 64;
/** Output/tool-output must accumulate this many characters before it counts. */
export const LIVE_PROGRESS_OUTPUT_STEP = 32;

const SEEN_CAP = 4096;

interface Entry {
  /** Ordering time of the current run (ms epoch, from the event's own clock). */
  at: number;
  /** Characters of output/thinking seen before the run anchored. */
  output: number;
  thinking: number;
  /** Last running state seen, so a state change re-anchors only once. */
  status?: "running" | "awaiting-approval";
}

const keyOf = (machineId: string | null | undefined, threadId: string) => `${machineId ?? ""}\u0000${threadId}`;

export class LiveProgress {
  private readonly entries = new Map<string, Entry>();
  /** Highest event seq folded per thread; replays at or below it change nothing. */
  private readonly seen = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Bumps whenever an ordering timestamp anchors, re-anchors, or clears. */
  version = 0;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** The run's ordering time for one thread, or undefined when it has none. */
  get(machineId: string | null | undefined, threadId: string): number | undefined {
    return this.entries.get(keyOf(machineId, threadId))?.at || undefined;
  }

  /**
   * Fold one event. Returns true when an ordering timestamp anchored,
   * re-anchored, or cleared (the caller re-sorts / re-renders); false for
   * steady progress ticks and everything else, which is the common case for
   * streaming deltas.
   */
  note(machineId: string | null | undefined, event: ThreadEvent): boolean {
    const key = keyOf(machineId, event.thread_id);
    const seen = this.seen.get(key);
    if (seen !== undefined && event.seq <= seen) return false;
    this.seen.set(key, event.seq);
    if (this.seen.size > SEEN_CAP) {
      // Drop the oldest tombstones; a replay that old re-derives from its own
      // event times and any terminal event in it clears again.
      for (const old of this.seen.keys()) {
        if (this.seen.size <= SEEN_CAP) break;
        if (!this.entries.has(old)) this.seen.delete(old);
      }
    }

    switch (event.kind) {
      case "turn_completed":
      case "turn_failed":
      case "thread_archived":
        return this.clearKey(key);
      case "thread_created":
      case "thread_updated": {
        // A settled record clears any anchor; leaving the running states
        // ends the run the anchor belonged to.
        if (event.thread.status !== "running" && event.thread.status !== "awaiting-approval")
          return this.clearKey(key);
        const entry = this.entry(key);
        const previous = entry.status;
        entry.status = event.thread.status;
        // A state change between running and awaiting-approval is a real
        // event and may reorder once; the same state repeated (title, pin,
        // persisted-time writes) never moves the anchor. A first sighting
        // only records the state: the run's first progress anchors it.
        if (previous && previous !== event.thread.status) return this.anchor(key, event, true);
        return false;
      }
      case "turn_started":
      case "message_steered":
      case "turn_resumed": {
        // A genuinely new message (or a settled turn reopening) starts a
        // run: it rises once, at that message's time, even if the previous
        // run's clear was never seen.
        this.entry(key).status = "running";
        return this.anchor(key, event, true);
      }
      case "approval_requested":
      case "user_input_requested": {
        // Entering awaiting-approval is a state change and may reorder
        // once. A further request while already blocked changes no state,
        // and the thread record that follows carries the same state, so
        // neither moves the anchor again. Leaving the state re-anchors on
        // the thread record's transition back to running, not on one
        // approval resolving while others may still be pending.
        const entry = this.entry(key);
        if (entry.status === "awaiting-approval") return false;
        entry.status = "awaiting-approval";
        return this.anchor(key, event, true);
      }
      case "assistant_text_delta":
        return this.accumulate(key, event, "output", event.delta.length, LIVE_PROGRESS_OUTPUT_STEP);
      case "tool_call_output_delta":
        return this.accumulate(key, event, "output", event.delta.length, LIVE_PROGRESS_OUTPUT_STEP);
      case "assistant_thinking_delta":
        return this.accumulate(key, event, "thinking", event.delta.length, LIVE_PROGRESS_THINKING_STEP);
      case "assistant_message_completed":
        return event.text.length || event.thinking?.length ? this.anchor(key, event, false) : false;
      case "tool_call_started":
      case "tool_call_completed":
      case "image_received":
        return this.anchor(key, event, false);
      case "runtime_task_started":
      case "runtime_task_updated":
      case "runtime_task_completed":
        return this.anchor(key, event, false);
      default:
        return false;
    }
  }

  private entry(key: string): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { at: 0, output: 0, thinking: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private accumulate(key: string, event: ThreadEvent, field: "output" | "thinking", chars: number, step: number): boolean {
    if (!chars) return false;
    const entry = this.entry(key);
    // The run already anchored: steady streaming refreshes in place.
    if (entry.at) return false;
    entry[field] += chars;
    if (entry[field] < step) return false;
    return this.anchor(key, event, false);
  }

  /**
   * Set the run's ordering time from the event's own clock. Progress only
   * anchors a run that has none yet (`reanchor` false), so ticks after the
   * first activity never reorder; a real event re-anchors even over an
   * existing value. A replayed or out-of-order time is kept out by the seq
   * guard in `note`.
   */
  private anchor(key: string, event: ThreadEvent, reanchor: boolean): boolean {
    const at = Date.parse(event.at);
    if (Number.isNaN(at)) return false;
    const entry = this.entry(key);
    if (entry.at && !reanchor) return false;
    if (entry.at === at) return false;
    entry.at = at;
    entry.output = 0;
    entry.thinking = 0;
    this.changed();
    return true;
  }

  private clearKey(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || !this.entries.delete(key)) return false;
    if (!entry.at) return false;
    this.changed();
    return true;
  }

  /** The turn stopped (or the row left): settle back to the persisted time. */
  clearThread(machineId: string | null | undefined, threadId: string): boolean {
    return this.clearKey(keyOf(machineId, threadId));
  }

  /**
   * A machine disconnected: its anchors clear, and its seq tombstones go
   * too, so the replay after reconnect restores the original run times
   * from the events themselves.
   */
  clearMachine(machineId: string | null | undefined): boolean {
    const prefix = `${machineId ?? ""}\u0000`;
    let cleared = false;
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) cleared = this.entries.delete(key) || cleared;
    for (const key of [...this.seen.keys()]) if (key.startsWith(prefix)) this.seen.delete(key);
    if (cleared) this.changed();
    return cleared;
  }

  clearAll(): boolean {
    const cleared = this.entries.size > 0;
    this.entries.clear();
    this.seen.clear();
    if (cleared) this.changed();
    return cleared;
  }
}

/** A thread's run ordering time (ms), or undefined: the caller's machine keying. */
export type LiveProgressOf = (thread: Thread) => number | undefined;

/**
 * The time recent-activity ordering uses: the persisted update time, raised
 * to the run's first-activity time while the thread is running (or held at an
 * approval mid-turn). A persisted update newer than the anchor still wins,
 * a settled thread never reads a stale anchor, and the persisted field
 * itself is never rewritten.
 */
export function effectiveUpdatedAt(thread: Thread, progressOf?: LiveProgressOf): number {
  const persisted = Date.parse(thread.updated_at) || 0;
  if (thread.status !== "running" && thread.status !== "awaiting-approval") return persisted;
  const live = progressOf?.(thread);
  return live !== undefined && live > persisted ? live : persisted;
}

/** Most recent first, by effective time; ties keep the persisted order. */
export function byRecentLive(progressOf?: LiveProgressOf): (a: Thread, b: Thread) => number {
  return (a, b) =>
    effectiveUpdatedAt(b, progressOf) - effectiveUpdatedAt(a, progressOf) ||
    b.updated_at.localeCompare(a.updated_at);
}

/** Pinned first, then most recent by effective time: the sidebar order. */
export function byPinnedThenRecentLive(progressOf?: LiveProgressOf): (a: Thread, b: Thread) => number {
  const recent = byRecentLive(progressOf);
  return (a, b) => Number(b.pinned) - Number(a.pinned) || recent(a, b);
}
