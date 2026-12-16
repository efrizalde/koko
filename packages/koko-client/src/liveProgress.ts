// Live progress ordering (#658): while a thread runs, recent-activity order
// follows the last substantive progress it made, not only the persisted
// `updated_at` (which a long turn only rewrites when it ends). The live
// timestamp is in-memory only: it never rewrites the persisted time, and it
// clears when the turn stops or the machine disconnects, so the thread
// settles back to its persisted position.
//
// What counts as progress: assistant output, tool starts/output/completion,
// runtime-task progress, and thinking deltas past a small step threshold.
// Heartbeat traffic (usage/command notices, duration-only task updates) never
// counts. Advances are throttled so the list does not churn under the pointer,
// and each advance uses the event's own time, so a replay after reconnect
// restores the original progress time instead of stamping "now".
//
// Entries are keyed per machine: identical thread ids on two machines never
// collide. Callers pass the owning machine id (null/undefined for the machine
// the reader is at, when its threads carry no machine id).
import type { Thread, ThreadEvent } from "./types.ts";

/** At most one ordering advance per thread inside this window. */
export const LIVE_PROGRESS_THROTTLE_MS = 5_000;
/** Thinking must accumulate this many characters before it counts as a step. */
export const LIVE_PROGRESS_THINKING_STEP = 64;
/** Output/tool-output must accumulate this many characters before it counts. */
export const LIVE_PROGRESS_OUTPUT_STEP = 32;

const SEEN_CAP = 4096;

interface Entry {
  /** Last advanced progress time (ms epoch, from the event's own clock). */
  at: number;
  /** Characters of output/thinking seen since the last advance. */
  output: number;
  thinking: number;
  /** Runtime-task progress signatures, so duration-only updates stay heartbeat. */
  tasks: Map<string, string>;
}

const keyOf = (machineId: string | null | undefined, threadId: string) => `${machineId ?? ""}\u0000${threadId}`;

/** The progress signature of a runtime task: everything but its duration. */
function taskSignature(event: Extract<ThreadEvent, { kind: "runtime_task_started" | "runtime_task_updated" | "runtime_task_completed" }>): string {
  const task = event.task;
  return [
    task.status,
    task.title,
    task.detail ?? "",
    task.last_tool_name ?? "",
    task.stats?.token_count ?? "",
    task.stats?.tool_uses ?? "",
  ].join("\u0001");
}

export class LiveProgress {
  private readonly entries = new Map<string, Entry>();
  /** Highest event seq folded per thread; replays at or below it change nothing. */
  private readonly seen = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Bumps whenever an ordering timestamp advances or clears. */
  version = 0;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** The live progress time for one thread, or undefined when it has none. */
  get(machineId: string | null | undefined, threadId: string): number | undefined {
    return this.entries.get(keyOf(machineId, threadId))?.at || undefined;
  }

  /**
   * Fold one event. Returns true when an ordering timestamp advanced or
   * cleared (the caller re-sorts / re-renders); false for everything else,
   * which is the common case for streaming deltas.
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
      case "thread_updated":
        // A settled record clears any live value; a running one keeps it.
        if (event.thread.status === "idle" || event.thread.status === "failed" || event.thread.status === "archived")
          return this.clearKey(key);
        return false;
      case "assistant_text_delta":
        return this.accumulate(key, event, "output", event.delta.length, LIVE_PROGRESS_OUTPUT_STEP);
      case "tool_call_output_delta":
        return this.accumulate(key, event, "output", event.delta.length, LIVE_PROGRESS_OUTPUT_STEP);
      case "assistant_thinking_delta":
        return this.accumulate(key, event, "thinking", event.delta.length, LIVE_PROGRESS_THINKING_STEP);
      case "assistant_message_completed":
        return event.text.length || event.thinking?.length ? this.advance(key, event) : false;
      case "tool_call_started":
      case "tool_call_completed":
      case "image_received":
        return this.advance(key, event);
      case "runtime_task_started":
      case "runtime_task_completed":
        this.entry(key).tasks.set(event.task.id, taskSignature(event));
        return this.advance(key, event);
      case "runtime_task_updated": {
        const entry = this.entry(key);
        const signature = taskSignature(event);
        if (entry.tasks.get(event.task.id) === signature) return false;
        entry.tasks.set(event.task.id, signature);
        return this.advance(key, event);
      }
      default:
        return false;
    }
  }

  private entry(key: string): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { at: 0, output: 0, thinking: 0, tasks: new Map() };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private accumulate(key: string, event: ThreadEvent, field: "output" | "thinking", chars: number, step: number): boolean {
    if (!chars) return false;
    const entry = this.entry(key);
    entry[field] += chars;
    if (entry[field] < step) return false;
    return this.advance(key, event);
  }

  private advance(key: string, event: ThreadEvent): boolean {
    const at = Date.parse(event.at);
    if (Number.isNaN(at)) return false;
    const entry = this.entry(key);
    // First progress lands at once; later advances are throttled, and a
    // replayed or out-of-order time never moves the value backwards. The
    // accumulated step is kept while throttled, so the next event past the
    // window advances even if it is small.
    if (entry.at && at - entry.at < LIVE_PROGRESS_THROTTLE_MS) return false;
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
   * A machine disconnected: its live values clear, and its seq tombstones go
   * too, so the replay after reconnect restores the original progress times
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

/** A thread's live progress time (ms), or undefined: the caller's machine keying. */
export type LiveProgressOf = (thread: Thread) => number | undefined;

/**
 * The time recent-activity ordering uses: the persisted update time, raised
 * to the live progress time while the thread is running (or held at an
 * approval mid-turn). A settled thread never reads a stale live value, and
 * the persisted field itself is never rewritten.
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
