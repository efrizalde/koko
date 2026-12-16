import { expect, test } from "bun:test";
import {
  LiveProgress,
  byPinnedThenRecentLive,
  byRecentLive,
  effectiveUpdatedAt,
  LIVE_PROGRESS_OUTPUT_STEP,
  LIVE_PROGRESS_THINKING_STEP,
} from "./liveProgress.ts";
import type { Thread, ThreadEvent } from "./types.ts";

const T0 = Date.parse("2026-12-16T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function thread(partial: Partial<Thread> & { id: string }): Thread {
  return {
    project_id: "p",
    title: partial.id,
    provider: { kind: "codex", instance: "default" },
    permission_mode: "supervised",
    status: "running",
    cwd: "/tmp",
    pinned: false,
    created_at: iso(T0 - 86_400_000),
    updated_at: iso(T0 - 86_400_000),
    last_seq: 1,
    ...partial,
  } as Thread;
}

let seq = 0;
const ev = (partial: Record<string, unknown>): ThreadEvent =>
  ({ seq: ++seq, thread_id: "old", at: iso(T0), ...partial }) as ThreadEvent;
const text = (at: number, chars: number, threadId = "old") =>
  ev({ kind: "assistant_text_delta", thread_id: threadId, at: iso(at), message_id: "m", origin: { kind: "root" }, delta: "x".repeat(chars) });
const thinking = (at: number, chars: number, threadId = "old") =>
  ev({ kind: "assistant_thinking_delta", thread_id: threadId, at: iso(at), message_id: "m", origin: { kind: "root" }, delta: "x".repeat(chars) });
const turnStarted = (at: number, threadId = "old") =>
  ev({ kind: "turn_started", thread_id: threadId, at: iso(at), message_id: "m", message: { parts: [] } });

test("a restarted old thread rises while producing output; a newer idle thread still outranks stale progress", () => {
  seq = 0;
  const progress = new LiveProgress();
  const old = thread({ id: "old" });
  const idle = thread({ id: "idle", status: "idle", updated_at: iso(T0 + 60_000) });
  const of = (t: Thread) => progress.get(null, t.id);
  expect([old, idle].sort(byRecentLive(of)).map((t) => t.id)).toEqual(["idle", "old"]);
  // Output past the step threshold advances the live time to the event's time.
  expect(progress.note(null, text(T0 + 120_000, LIVE_PROGRESS_OUTPUT_STEP))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 120_000);
  expect([old, idle].sort(byRecentLive(of)).map((t) => t.id)).toEqual(["old", "idle"]);
  // The persisted time is never rewritten.
  expect(old.updated_at).toBe(iso(T0 - 86_400_000));
  expect(effectiveUpdatedAt(old, of)).toBe(T0 + 120_000);
});

test("small deltas accumulate to the step; thinking needs its own larger step", () => {
  seq = 0;
  const progress = new LiveProgress();
  expect(progress.note(null, text(T0, LIVE_PROGRESS_OUTPUT_STEP - 1))).toBe(false);
  expect(progress.get(null, "old")).toBeUndefined();
  expect(progress.note(null, text(T0 + 1000, 1))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 1000);

  const thinkingOnly = new LiveProgress();
  seq = 0;
  expect(thinkingOnly.note(null, thinking(T0, LIVE_PROGRESS_THINKING_STEP - 1))).toBe(false);
  expect(thinkingOnly.note(null, thinking(T0 + 1000, 1))).toBe(true);
  expect(thinkingOnly.get(null, "old")).toBe(T0 + 1000);
});

test("two threads streaming concurrently keep a stable order; steady ticks never move an anchor (#745)", () => {
  seq = 0;
  const progress = new LiveProgress();
  const a = thread({ id: "a" });
  const b = thread({ id: "b" });
  const of = (t: Thread) => progress.get(null, t.id);
  // Each run anchors once, at its first activity; b started later, so b leads.
  expect(progress.note(null, text(T0, 100, "a"))).toBe(true);
  expect(progress.note(null, text(T0 + 1000, 100, "b"))).toBe(true);
  expect([a, b].sort(byRecentLive(of)).map((t) => t.id)).toEqual(["b", "a"]);
  const version = progress.version;
  // Alternating thinking, output, tool, message, and runtime-task ticks from
  // both threads refresh in place: no anchor moves, no re-sort is requested,
  // and the relative order stands however long the runs stream.
  for (let round = 1; round <= 5; round++) {
    const at = T0 + round * 60_000;
    expect(progress.note(null, thinking(at, 500, "a"))).toBe(false);
    expect(progress.note(null, text(at + 1000, 500, "b"))).toBe(false);
    expect(progress.note(null, ev({ kind: "tool_call_started", thread_id: "a", at: iso(at + 2000), call: { id: "c" }, origin: { kind: "root" } }))).toBe(false);
    expect(progress.note(null, ev({ kind: "tool_call_completed", thread_id: "b", at: iso(at + 3000), tool_call_id: "c", output: "done", is_error: false }))).toBe(false);
    expect(progress.note(null, ev({ kind: "assistant_message_completed", thread_id: "a", at: iso(at + 4000), message_id: "m", origin: { kind: "root" }, text: "reply", thinking: null }))).toBe(false);
    expect(progress.note(null, ev({ kind: "runtime_task_updated", thread_id: "b", at: iso(at + 5000), task: { id: "task-1", thread_id: "b", status: "running", title: "Run", detail: `step ${round}` } }))).toBe(false);
    expect([a, b].sort(byRecentLive(of)).map((t) => t.id)).toEqual(["b", "a"]);
  }
  expect(progress.get(null, "a")).toBe(T0);
  expect(progress.get(null, "b")).toBe(T0 + 1000);
  expect(progress.version).toBe(version);
});

test("a new message anchors the run at once; heartbeat traffic does not", () => {
  seq = 0;
  const progress = new LiveProgress();
  expect(progress.note(null, ev({ kind: "provider_usage_updated", at: iso(T0), usage: {} }))).toBe(false);
  expect(progress.get(null, "old")).toBeUndefined();
  // The message that starts the run is its first activity: a long-idle
  // thread rises once, before any output streams.
  expect(progress.note(null, turnStarted(T0 + 1000))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 1000);
  // Tool progress after that is steady streaming and stays pinned.
  expect(
    progress.note(null, ev({ kind: "tool_call_started", at: iso(T0 + 2000), call: { id: "c" }, origin: { kind: "root" } })),
  ).toBe(false);
  expect(progress.get(null, "old")).toBe(T0 + 1000);
});

test("runtime-task progress anchors a run joined mid-flight; later task ticks stay pinned", () => {
  seq = 0;
  const progress = new LiveProgress();
  const task = (detail: string, duration: number) => ({
    id: "task-1", thread_id: "old", status: "running", title: "Run", detail,
    stats: { duration_ms: duration, token_count: 10, tool_uses: 1 },
  });
  expect(progress.note(null, ev({ kind: "runtime_task_started", at: iso(T0), task: task("a", 1) }))).toBe(true);
  // Duration-only and changed-detail updates alike are steady progress now.
  expect(progress.note(null, ev({ kind: "runtime_task_updated", at: iso(T0 + 60_000), task: task("a", 60_000) }))).toBe(false);
  expect(progress.note(null, ev({ kind: "runtime_task_updated", at: iso(T0 + 61_000), task: task("b", 61_000) }))).toBe(false);
  expect(progress.note(null, ev({ kind: "runtime_task_completed", at: iso(T0 + 62_000), task: task("b", 62_000) }))).toBe(false);
  expect(progress.get(null, "old")).toBe(T0);
});

test("a new run after idle rises once again, and a steered message re-anchors", () => {
  seq = 0;
  const progress = new LiveProgress();
  const old = thread({ id: "old" });
  const idle = thread({ id: "idle", status: "idle", updated_at: iso(T0 + 30_000) });
  const of = (t: Thread) => progress.get(null, t.id);
  expect(progress.note(null, turnStarted(T0))).toBe(true);
  expect(progress.note(null, text(T0 + 5000, 100))).toBe(false);
  // The run ends and the thread leaves the running state: anchor clears.
  expect(progress.note(null, ev({ kind: "turn_completed", at: iso(T0 + 6000), stop_reason: "completed", usage: {}, cost_usd: null, duration_ms: 1 }))).toBe(true);
  expect(progress.note(null, ev({ kind: "thread_updated", at: iso(T0 + 6000), thread: { ...old, status: "idle" } }))).toBe(false);
  expect(progress.get(null, "old")).toBeUndefined();
  // Long after, a new message starts a new run: it rises once, past the
  // thread that was newer while it sat idle, then streams in place.
  expect(progress.note(null, turnStarted(T0 + 3_600_000))).toBe(true);
  expect([old, idle].sort(byRecentLive(of)).map((t) => t.id)).toEqual(["old", "idle"]);
  expect(progress.note(null, text(T0 + 3_660_000, 100))).toBe(false);
  expect(progress.get(null, "old")).toBe(T0 + 3_600_000);
  // A queued follow-up is not run activity yet; steering one into the
  // running turn is a genuinely new message and may reorder once.
  expect(progress.note(null, ev({ kind: "message_queued", at: iso(T0 + 3_700_000), message: { id: "q" } }))).toBe(false);
  expect(progress.note(null, ev({ kind: "message_steered", at: iso(T0 + 3_800_000), message_id: "q", message: { parts: [] } }))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 3_800_000);
  expect(progress.note(null, text(T0 + 3_900_000, 100))).toBe(false);
});

test("a state change re-anchors once; repeats and one resolved approval do not", () => {
  seq = 0;
  const progress = new LiveProgress();
  const old = thread({ id: "old" });
  expect(progress.note(null, turnStarted(T0))).toBe(true);
  expect(progress.note(null, ev({ kind: "thread_updated", at: iso(T0 + 1000), thread: { ...old, status: "running" } }))).toBe(false);
  // Entering awaiting-approval may reorder once.
  expect(progress.note(null, ev({ kind: "approval_requested", at: iso(T0 + 10_000), approval: { id: "a1" } }))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 10_000);
  // A second request while blocked, and the thread record carrying the same
  // state, change nothing.
  expect(progress.note(null, ev({ kind: "user_input_requested", at: iso(T0 + 11_000), approval: { id: "a2" } }))).toBe(false);
  expect(progress.note(null, ev({ kind: "thread_updated", at: iso(T0 + 12_000), thread: { ...old, status: "awaiting-approval" } }))).toBe(false);
  // One approval resolving may leave another pending, so it alone does not
  // move the anchor; the record's transition back to running does, once.
  expect(progress.note(null, ev({ kind: "approval_resolved", at: iso(T0 + 13_000), approval_id: "a1", decision: { kind: "allow" } }))).toBe(false);
  expect(progress.note(null, ev({ kind: "thread_updated", at: iso(T0 + 14_000), thread: { ...old, status: "running" } }))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 14_000);
  expect(progress.note(null, text(T0 + 60_000, 100))).toBe(false);
  // A persisted activity update newer than the anchor still wins ordering.
  const persisted = { ...old, updated_at: iso(T0 + 90_000) };
  expect(effectiveUpdatedAt(persisted, (t) => progress.get(null, t.id))).toBe(T0 + 90_000);
});

test("stopping clears the live value and ordering matches persisted times again", () => {
  seq = 0;
  const progress = new LiveProgress();
  const old = thread({ id: "old" });
  const idle = thread({ id: "idle", status: "idle", updated_at: iso(T0 + 60_000) });
  const of = (t: Thread) => progress.get(null, t.id);
  progress.note(null, text(T0 + 120_000, 100));
  expect([old, idle].sort(byRecentLive(of))[0]!.id).toBe("old");
  expect(
    progress.note(null, ev({ kind: "turn_completed", at: iso(T0 + 121_000), stop_reason: "completed", usage: {}, cost_usd: null, duration_ms: 1 })),
  ).toBe(true);
  expect(progress.get(null, "old")).toBeUndefined();
  const settled = { ...old, status: "idle" as const };
  expect([settled, idle].sort(byRecentLive(of)).map((t) => t.id)).toEqual(["idle", "old"]);
  // A replayed pre-stop delta cannot resurrect the cleared value.
  const replay = text(T0 + 120_000, 100);
  replay.seq = 1;
  expect(progress.note(null, replay)).toBe(false);
  expect(progress.get(null, "old")).toBeUndefined();
});

test("identical ids on different machines never collide; disconnect clears one machine", () => {
  seq = 0;
  const progress = new LiveProgress();
  progress.note("machine-a", text(T0 + 10_000, 100));
  seq = 0;
  progress.note("machine-b", text(T0 + 20_000, 100));
  expect(progress.get("machine-a", "old")).toBe(T0 + 10_000);
  expect(progress.get("machine-b", "old")).toBe(T0 + 20_000);
  expect(progress.get(null, "old")).toBeUndefined();
  // Steady ticks on one machine never move either copy's anchor.
  expect(progress.note("machine-a", text(T0 + 90_000, 100))).toBe(false);
  expect(progress.note("machine-b", text(T0 + 95_000, 100))).toBe(false);
  expect(progress.get("machine-a", "old")).toBe(T0 + 10_000);
  expect(progress.get("machine-b", "old")).toBe(T0 + 20_000);
  expect(progress.clearMachine("machine-a")).toBe(true);
  expect(progress.get("machine-a", "old")).toBeUndefined();
  expect(progress.get("machine-b", "old")).toBe(T0 + 20_000);
});

test("replay after reconnect keeps the original progress time, not now", () => {
  seq = 0;
  const progress = new LiveProgress();
  const original = text(T0 + 10_000, 100);
  progress.note("machine-a", original);
  progress.clearMachine("machine-a");
  // The same event replayed after reconnect restores its own time.
  expect(progress.note("machine-a", original)).toBe(true);
  expect(progress.get("machine-a", "old")).toBe(T0 + 10_000);
  // A duplicate replay while connected changes nothing.
  expect(progress.note("machine-a", original)).toBe(false);
  expect(progress.get("machine-a", "old")).toBe(T0 + 10_000);
  // Later ticks in the replayed run stay pinned to the original anchor.
  expect(progress.note("machine-a", text(T0 + 80_000, 100))).toBe(false);
  expect(progress.get("machine-a", "old")).toBe(T0 + 10_000);
});

test("a settled thread never reads a stale live value; pinned still wins; created order is untouched", () => {
  seq = 0;
  const progress = new LiveProgress();
  progress.note(null, text(T0 + 999_000, 100));
  const of = (t: Thread) => progress.get(null, t.id);
  const settled = thread({ id: "old", status: "idle", updated_at: iso(T0) });
  expect(effectiveUpdatedAt(settled, of)).toBe(T0);
  const pinned = thread({ id: "pinned", status: "idle", pinned: true, updated_at: iso(T0 - 1000) });
  const running = thread({ id: "old", updated_at: iso(T0) });
  expect([running, pinned].sort(byPinnedThenRecentLive(of)).map((t) => t.id)).toEqual(["pinned", "old"]);
  // Without a resolver the order is exactly the persisted one.
  const a = thread({ id: "a", status: "idle", updated_at: iso(T0), created_at: iso(T0 - 5000) });
  const b = thread({ id: "b", status: "idle", updated_at: iso(T0), created_at: iso(T0) });
  expect([a, b].sort(byRecentLive()).map((t) => t.id)).toEqual(["a", "b"]);
});
