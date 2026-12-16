import { expect, test } from "bun:test";
import {
  LiveProgress,
  byPinnedThenRecentLive,
  byRecentLive,
  effectiveUpdatedAt,
  LIVE_PROGRESS_OUTPUT_STEP,
  LIVE_PROGRESS_THINKING_STEP,
  LIVE_PROGRESS_THROTTLE_MS,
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
const thinking = (at: number, chars: number) =>
  ev({ kind: "assistant_thinking_delta", at: iso(at), message_id: "m", origin: { kind: "root" }, delta: "x".repeat(chars) });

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

test("advances are throttled; the next substantive event past the window advances", () => {
  seq = 0;
  const progress = new LiveProgress();
  expect(progress.note(null, text(T0, 100))).toBe(true);
  expect(progress.note(null, text(T0 + LIVE_PROGRESS_THROTTLE_MS - 1, 100))).toBe(false);
  expect(progress.get(null, "old")).toBe(T0);
  expect(progress.note(null, text(T0 + LIVE_PROGRESS_THROTTLE_MS, 1))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + LIVE_PROGRESS_THROTTLE_MS);
});

test("tool progress counts; heartbeat traffic does not", () => {
  seq = 0;
  const progress = new LiveProgress();
  expect(progress.note(null, ev({ kind: "provider_usage_updated", at: iso(T0), usage: {} }))).toBe(false);
  expect(progress.note(null, ev({ kind: "turn_started", at: iso(T0), message_id: "m", message: { parts: [] } }))).toBe(false);
  expect(progress.get(null, "old")).toBeUndefined();
  expect(
    progress.note(null, ev({ kind: "tool_call_started", at: iso(T0 + 1000), call: { id: "c" }, origin: { kind: "root" } })),
  ).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 1000);
});

test("runtime-task updates count only when their progress signature changes", () => {
  seq = 0;
  const progress = new LiveProgress();
  const task = (detail: string, duration: number) => ({
    id: "task-1", thread_id: "old", status: "running", title: "Run", detail,
    stats: { duration_ms: duration, token_count: 10, tool_uses: 1 },
  });
  expect(progress.note(null, ev({ kind: "runtime_task_started", at: iso(T0), task: task("a", 1) }))).toBe(true);
  // Duration-only: heartbeat, even past the throttle window.
  expect(progress.note(null, ev({ kind: "runtime_task_updated", at: iso(T0 + 60_000), task: task("a", 60_000) }))).toBe(false);
  expect(progress.get(null, "old")).toBe(T0);
  expect(progress.note(null, ev({ kind: "runtime_task_updated", at: iso(T0 + 61_000), task: task("b", 61_000) }))).toBe(true);
  expect(progress.get(null, "old")).toBe(T0 + 61_000);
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
