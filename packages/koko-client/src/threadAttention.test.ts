import { expect, test } from "bun:test";
import {
  attentionItems,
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
