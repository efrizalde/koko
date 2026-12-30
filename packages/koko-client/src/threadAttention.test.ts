import { expect, test } from "bun:test";
import {
  attentionItems,
  belowFoldAttention,
  canMarkUnread,
  markAllReadTargets,
  markUnreadSignals,
  mergeUnread,
  nextAttentionThread,
  ownManualMark,
  attentionKind,
  FAILED_ATTENTION_TTL_MS,
  nextFailedAttentionExpiry,
  threadAttention,
  type AttentionSignals,
} from "./threadAttention.ts";
import type { Thread } from "./types.ts";

const FAILED_AT = Date.parse("2026-12-11T08:00:00.000Z");

function thread(partial: Partial<Thread> & { id: string }): Thread {
  return {
    project_id: "project-1",
    title: partial.id,
    provider: { kind: "claude-code", instance: "claude-1" },
    permission_mode: "supervised",
    status: "failed",
    cwd: "/tmp/project",
    pinned: false,
    created_at: "2026-12-11T07:00:00.000Z",
    updated_at: new Date(FAILED_AT).toISOString(),
    last_seq: 10,
    ...partial,
  } as Thread;
}

const failed = (id: string, failedAt = FAILED_AT) =>
  thread({ id, status: "failed", updated_at: new Date(failedAt).toISOString() });

test("the failed-attention bound is four hours", () => {
  expect(FAILED_ATTENTION_TTL_MS).toBe(4 * 60 * 60 * 1000);
});

test("a fresh failure claims attention", () => {
  expect(attentionKind(failed("a"), { now: FAILED_AT })).toBe("failed");
  expect(attentionKind(failed("a"), { now: FAILED_AT + 60_000 })).toBe("failed");
});

test("a failure past the bound stops claiming attention", () => {
  expect(attentionKind(failed("a"), { now: FAILED_AT + FAILED_ATTENTION_TTL_MS + 1 })).toBeNull();
  expect(attentionKind(failed("a"), { now: FAILED_AT + 24 * 60 * 60 * 1000 })).toBeNull();
});

test("the claim holds until the bound and clears exactly at it", () => {
  expect(attentionKind(failed("a"), { now: FAILED_AT + FAILED_ATTENTION_TTL_MS - 1 })).toBe("failed");
  expect(attentionKind(failed("a"), { now: FAILED_AT + FAILED_ATTENTION_TTL_MS })).toBeNull();
});

test("expiry drops the thread from the attention list but leaves its state alone", () => {
  const old = failed("old");
  const signals: AttentionSignals = { now: FAILED_AT + FAILED_ATTENTION_TTL_MS };
  expect(attentionItems([old], signals)).toEqual([]);
  expect(threadAttention(old, signals).kind).toBeNull();
  expect(old.status).toBe("failed");
});

test("blocked attention never expires by age", () => {
  const ancient = FAILED_AT + 30 * 24 * 60 * 60 * 1000;
  const waiting = thread({ id: "w", status: "awaiting-approval" });
  expect(attentionKind(waiting, { now: ancient })).toBe("blocked");
  // A failed thread whose delegated agent waits is blocked, and stays blocked past the bound.
  const parent = failed("p");
  expect(attentionKind(parent, { now: ancient, pending: { p: { child: "question" } } })).toBe("blocked");
});

test("finished-unseen attention never expires by age", () => {
  const ancient = FAILED_AT + 30 * 24 * 60 * 60 * 1000;
  const done = thread({ id: "d", status: "idle" });
  expect(attentionKind(done, { now: ancient, unread: { d: true } })).toBe("done");
});

test("a silent last turn never resurfaces as done, but a manual mark still asks", () => {
  const silent = thread({ id: "s", status: "idle", last_turn_attention: "silent" });
  // A stale automatic mark (a replay after reconnect, a cached list) is not attention.
  expect(attentionKind(silent, { now: FAILED_AT, unread: { s: true } })).toBeNull();
  expect(threadAttention(silent, { now: FAILED_AT, unread: { s: true } }).unread).toBe(false);
  expect(attentionItems([silent], { now: FAILED_AT, unread: { s: true } })).toEqual([]);
  expect(markAllReadTargets([silent], { now: FAILED_AT, unread: { s: true } })).toEqual([]);
  // The person marking it unread by hand is their own ask and wins.
  const manual = { now: FAILED_AT, unread: { s: true }, manualUnread: { s: true } };
  expect(attentionKind(silent, manual)).toBe("done");
  expect(threadAttention(silent, manual).unread).toBe(true);
  // A notify policy and no policy keep the ordinary unread rule.
  const notify = thread({ id: "n", status: "idle", last_turn_attention: "notify" });
  expect(attentionKind(notify, { now: FAILED_AT, unread: { n: true } })).toBe("done");
  expect(attentionKind(notify, { now: FAILED_AT })).toBeNull();
});

test("a silent policy never hides a waiting or failed thread", () => {
  const waiting = thread({ id: "w", status: "awaiting-approval", last_turn_attention: "silent" });
  expect(attentionKind(waiting, { now: FAILED_AT })).toBe("blocked");
  const failedSilent = thread({ id: "f", status: "failed", last_turn_attention: "silent" });
  expect(attentionKind(failedSilent, { now: FAILED_AT })).toBe("failed");
});

test("a dismissal still wins over a fresh failure, and expiry needs no dismissal", () => {
  const t = failed("a");
  expect(attentionKind(t, { now: FAILED_AT, attentionDismissals: { a: 10 } })).toBeNull();
  expect(attentionKind(t, { now: FAILED_AT, attentionDismissals: { a: 9 } })).toBe("failed");
  expect(attentionKind(t, { now: FAILED_AT + FAILED_ATTENTION_TTL_MS, attentionDismissals: { a: 9 } })).toBeNull();
});

test("an unreadable failure time keeps the claim instead of dropping it", () => {
  const t = thread({ id: "a", status: "failed", updated_at: "not-a-time" });
  expect(attentionKind(t, { now: FAILED_AT + FAILED_ATTENTION_TTL_MS * 10 })).toBe("failed");
});

test("the next expiry is the earliest pending bound among counted failures", () => {
  const early = failed("early", FAILED_AT);
  const late = failed("late", FAILED_AT + 60 * 60 * 1000);
  const done = thread({ id: "d", status: "idle" });
  const signals: AttentionSignals = { now: FAILED_AT, unread: { d: true } };
  expect(nextFailedAttentionExpiry([late, done, early], signals)).toBe(FAILED_AT + FAILED_ATTENTION_TTL_MS);
});

test("no pending expiry once every failure has expired or none counts", () => {
  const t = failed("a");
  expect(nextFailedAttentionExpiry([t], { now: FAILED_AT + FAILED_ATTENTION_TTL_MS })).toBeNull();
  expect(nextFailedAttentionExpiry([t], { now: FAILED_AT, attentionDismissals: { a: 10 } })).toBeNull();
  expect(nextFailedAttentionExpiry([], { now: FAILED_AT })).toBeNull();
});

test("attention items keep fresh failures and drop expired ones together", () => {
  const fresh = failed("fresh", FAILED_AT + FAILED_ATTENTION_TTL_MS - 1000);
  const stale = failed("stale", FAILED_AT);
  const items = attentionItems([stale, fresh], { now: FAILED_AT + FAILED_ATTENTION_TTL_MS });
  expect(items.map((i) => i.thread.id)).toEqual(["fresh"]);
});

test("a snoozed thread claims no attention until it wakes, except when blocked", () => {
  const snoozed = thread({ id: "s", status: "failed", snoozed_indefinitely: true });
  expect(attentionKind(snoozed, { now: FAILED_AT })).toBeNull();
  expect(threadAttention(snoozed, { now: FAILED_AT, unread: { s: true } }).unread).toBe(false);
  const blocked = thread({ id: "b", status: "awaiting-approval", snoozed_indefinitely: true });
  expect(attentionKind(blocked, { now: FAILED_AT })).toBe("blocked");
  const expired = thread({ id: "e", status: "failed", snoozed_until: new Date(FAILED_AT - 1000).toISOString() });
  expect(attentionKind(expired, { now: FAILED_AT })).toBe("failed");
});

test("manual marks merge into unread without dropping finished-unseen marks", () => {
  const manual = [
    { thread_id: "b", device_id: "phone-1", token: "t1" },
    { thread_id: "b", device_id: "desktop-1", token: "t2" },
    { thread_id: "c", device_id: "phone-1", token: "t3" },
  ];
  expect(mergeUnread({ a: true }, manual)).toEqual({ a: true, b: true, c: true });
  expect(mergeUnread(undefined, undefined)).toEqual({});
  expect(ownManualMark(manual, "b", "desktop-1")?.token).toBe("t2");
  expect(ownManualMark(manual, "b", "tablet-1")).toBeUndefined();
});

test("mark unread is hidden while a thread waits or errored", () => {
  expect(canMarkUnread(thread({ id: "a", status: "idle" }))).toBe(true);
  expect(canMarkUnread(thread({ id: "a", status: "running" }))).toBe(true);
  expect(canMarkUnread(thread({ id: "a", status: "awaiting-approval" }))).toBe(false);
  expect(canMarkUnread(thread({ id: "a", status: "failed" }))).toBe(false);
  expect(canMarkUnread(thread({ id: "a", status: "archived" }))).toBe(false);
  expect(canMarkUnread(thread({ id: "a", status: "idle" }), { pending: { a: { child: "question" } } })).toBe(false);
});

test("the below-fold pill names waiting threads before unread ones, once each", () => {
  const rows = [
    { thread: thread({ id: "seen", status: "idle" }), visible: true },
    { thread: thread({ id: "u1", status: "idle", title: "Unread one" }), visible: false },
    { thread: thread({ id: "w1", status: "awaiting-approval", title: "Waiting one" }), visible: false },
    { thread: thread({ id: "w1", status: "awaiting-approval", title: "Waiting one" }), visible: false },
    { thread: thread({ id: "w2", status: "idle", title: "Child waits" }), visible: false },
  ];
  const signals: AttentionSignals = { unread: { u1: true, w1: true }, pending: { w2: { child: "approval" } } };
  expect(belowFoldAttention(rows, signals)).toEqual({ kind: "waiting", count: 2, threadId: "w1", title: "Waiting one" });
  // Waiting dealt with: the unread thread below the fold is named.
  expect(belowFoldAttention(rows.slice(0, 2), signals)).toEqual({ kind: "unread", count: 1, threadId: "u1", title: "Unread one" });
  // Nothing below, or no visible anchor: no pill, so it cannot stick.
  expect(belowFoldAttention(rows.map((row) => ({ ...row, visible: true })), signals)).toBeNull();
  expect(belowFoldAttention(rows.map((row) => ({ ...row, visible: false })), signals)).toBeNull();
  expect(belowFoldAttention([], signals)).toBeNull();
});

test("dismissed waiting threads do not raise the pill", () => {
  const rows = [
    { thread: thread({ id: "seen", status: "idle" }), visible: true },
    { thread: thread({ id: "w", status: "awaiting-approval" }), visible: false },
  ];
  expect(belowFoldAttention(rows, { attentionDismissals: { w: 10 } })).toBeNull();
});

test("a snoozed unread thread below the fold does not raise the pill until it wakes", () => {
  const now = FAILED_AT;
  const rows = [
    { thread: thread({ id: "seen", status: "idle" }), visible: true },
    { thread: thread({ id: "snoozed", status: "idle", snoozed_until: new Date(now + 60_000).toISOString() }), visible: false },
    { thread: thread({ id: "indefinite", status: "idle", snoozed_indefinitely: true }), visible: false },
  ];
  const signals: AttentionSignals = { now, unread: { snoozed: true, indefinite: true } };
  expect(belowFoldAttention(rows, signals)).toBeNull();
  // Once the deadline passes the same mark raises the pill, and a blocked
  // snoozed thread still counts as waiting.
  const woke = [
    rows[0]!,
    { thread: thread({ id: "snoozed", status: "idle", title: "Woke", snoozed_until: new Date(now - 60_000).toISOString() }), visible: false },
  ];
  expect(belowFoldAttention(woke, signals)).toEqual({ kind: "unread", count: 1, threadId: "snoozed", title: "Woke" });
  const blocked = [
    rows[0]!,
    { thread: thread({ id: "b", status: "awaiting-approval", title: "Blocked", snoozed_indefinitely: true }), visible: false },
  ];
  expect(belowFoldAttention(blocked, { now, unread: { b: true } })).toEqual({ kind: "waiting", count: 1, threadId: "b", title: "Blocked" });
});

test("a mark-all-as-read sweep takes awake unread threads in scope only", () => {
  const now = FAILED_AT;
  const threads = [
    thread({ id: "here", status: "idle" }),
    thread({ id: "snoozed", status: "idle", snoozed_until: new Date(now + 60_000).toISOString() }),
    thread({ id: "indefinite", status: "idle", snoozed_indefinitely: true }),
    thread({ id: "woke", status: "idle", snoozed_until: new Date(now - 60_000).toISOString() }),
    thread({ id: "elsewhere", status: "idle" }),
    thread({ id: "read", status: "idle" }),
    thread({ id: "archived", status: "archived" }),
    thread({ id: "child", status: "idle", parent_thread_id: "here" }),
  ];
  const unread = { here: true, snoozed: true, indefinite: true, woke: true, elsewhere: true, archived: true, child: true };
  const targets = markAllReadTargets(threads, { unread, now }, (t) => t.id !== "elsewhere");
  expect(targets.map((t) => t.id)).toEqual(["here", "woke"]);
  // Nothing unread in scope: the sweep is empty, which is the dimmed state.
  expect(markAllReadTargets(threads, { unread: { snoozed: true }, now })).toEqual([]);
  expect(markAllReadTargets(threads, { now })).toEqual([]);
});

test("attention cycles in priority order, wrapping, skipping archived and snoozed", () => {
  const now = FAILED_AT;
  const threads = [
    thread({ id: "done-old", status: "idle", updated_at: new Date(now - 60_000).toISOString() }),
    thread({ id: "failed-old", status: "failed", updated_at: new Date(now - 120_000).toISOString() }),
    thread({ id: "waiting", status: "awaiting-approval", updated_at: new Date(now - 180_000).toISOString() }),
    thread({ id: "done-new", status: "idle", updated_at: new Date(now).toISOString() }),
    thread({ id: "failed-new", status: "failed", updated_at: new Date(now - 30_000).toISOString() }),
    thread({ id: "archived", status: "archived" }),
    thread({ id: "snoozed-done", status: "idle", snoozed_indefinitely: true }),
    thread({ id: "snoozed-failed", status: "failed", snoozed_indefinitely: true }),
  ];
  const signals: AttentionSignals = { now, unread: { "done-old": true, "done-new": true, archived: true, "snoozed-done": true } };
  const items = attentionItems(threads, signals);
  expect(items.map((i) => i.thread.id)).toEqual(["waiting", "failed-new", "failed-old", "done-new", "done-old"]);
  // Each qualifying thread once per cycle, then wrap to the head.
  const visited: string[] = [];
  let current: string | null = null;
  for (let step = 0; step < items.length + 1; step++) {
    current = nextAttentionThread(items, current)?.id ?? null;
    visited.push(current!);
  }
  expect(visited).toEqual(["waiting", "failed-new", "failed-old", "done-new", "done-old", "waiting"]);
  expect(nextAttentionThread([], null)).toBeNull();
  expect(nextAttentionThread(items.slice(0, 1), "waiting")?.id).toBe("waiting");
});

test("dismissed threads stay out of the cycle and mark unread restores the badge", () => {
  const waiting = thread({ id: "w", status: "awaiting-approval", last_seq: 10 });
  const dismissed: AttentionSignals = { now: FAILED_AT, attentionDismissals: { w: 10 } };
  expect(attentionItems([waiting], dismissed)).toEqual([]);
  const restored = markUnreadSignals(dismissed, "w");
  expect(restored.unread).toEqual({ w: true });
  expect(restored.attentionDismissals).toEqual({});
  expect(attentionKind(waiting, { now: FAILED_AT, ...restored })).toBe("blocked");
  const done = thread({ id: "d", status: "idle" });
  expect(attentionKind(done, { now: FAILED_AT, ...markUnreadSignals({}, "d") })).toBe("done");
});

test("a recovered or rerunning thread does not count as failed from an older failure", () => {
  const signals: AttentionSignals = { now: FAILED_AT, unread: { a: true } };
  // Recovered and completed: the unread mark reads as done-unseen, never failed.
  expect(attentionKind(thread({ id: "a", status: "idle" }), signals)).toBe("done");
  expect(attentionItems([thread({ id: "a", status: "idle" })], signals).map((i) => i.kind)).toEqual(["done"]);
  // Rerunning: no failed claim while it works, unread mark or not.
  expect(attentionKind(thread({ id: "a", status: "running" }), signals)).toBeNull();
  expect(threadAttention(thread({ id: "a", status: "running" }), signals).kind).toBeNull();
  // A current unresolved failure still claims failed attention.
  expect(attentionKind(failed("a"), signals)).toBe("failed");
});
