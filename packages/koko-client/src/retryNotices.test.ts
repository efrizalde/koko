import { expect, test } from "bun:test";
import { applyEvent, foldRetryNotices, type Block, type ThreadState } from "./transcript.ts";

const notice = (seq: number, text: string, kind: string, key: string): Block => ({
  kind: "notice",
  id: `notice:${seq}`,
  turnId: "turn-1",
  at: "2026-12-17T00:00:00Z",
  seq,
  level: "warning",
  text,
  data: { kind, key },
});

test("three consecutive retries fold into one row showing the latest attempt", () => {
  const folded = foldRetryNotices([
    notice(2, "Retrying in 1 s (attempt 1 of 10).", "provider_retry", "overloaded_error"),
    notice(3, "Retrying in 2 s (attempt 2 of 10).", "provider_retry", "overloaded_error"),
    notice(4, "Retrying in 4 s (attempt 3 of 10).", "provider_retry", "overloaded_error"),
    notice(5, "Retrying in 1 s (attempt 1 of 10).", "provider_retry", "ECONNRESET"),
  ]);
  expect(folded.map((block) => (block.kind === "notice" ? block.text : block.kind))).toEqual([
    "Retrying in 4 s (attempt 3 of 10).",
    "Retrying in 1 s (attempt 1 of 10).",
  ]);
  // The merged row keeps the first row's identity, so it never jumps.
  expect(folded[0]!.id).toBe("notice:2");
});

test("live repeats merge and a recovered stream clears its reconnect row", () => {
  const base = {
    blocks: [notice(2, "Reconnecting... 2/5 (retrying)", "stream_reconnect", "responseStreamDisconnected")],
    lastSeq: 2,
  } as unknown as ThreadState;
  const event = (seq: number, text: string, data: Record<string, string>) =>
    ({
      seq,
      thread_id: "thread-1",
      turn_id: "turn-1",
      at: "2026-12-17T00:00:01Z",
      kind: "provider_notice",
      level: "warning",
      text,
      data,
      problem: null,
    }) as never;
  const merged = applyEvent(
    base,
    event(3, "Reconnecting... 3/5 (retrying)", { kind: "stream_reconnect", key: "responseStreamDisconnected" }),
  );
  expect(merged.blocks).toHaveLength(1);
  expect(merged.blocks[0]).toMatchObject({ id: "notice:2", text: "Reconnecting... 3/5 (retrying)" });
  const cleared = applyEvent(merged, event(4, "", { kind: "stream_reconnect_cleared" }));
  expect(cleared.blocks).toHaveLength(0);
});

test("a recovered retry clears live and on reload, a failed turn keeps its row", () => {
  const base = {
    blocks: [notice(2, "Rate limited. Retrying in 13 s (attempt 1 of 10).", "provider_retry", "rate_limit")],
    lastSeq: 2,
  } as unknown as ThreadState;
  const delta = {
    seq: 3,
    thread_id: "thread-1",
    turn_id: "turn-1",
    at: "2026-12-17T00:00:01Z",
    kind: "assistant_text_delta",
    message_id: "message-1",
    delta: "Back.",
  } as never;
  const recovered = applyEvent(base, delta);
  expect(recovered.blocks.map((block) => block.kind)).toEqual(["assistant"]);

  const assistant = { kind: "assistant", id: "message-1#0", turnId: "turn-1", seq: 3, origin: { kind: "root" } } as unknown as Block;
  const cleanEnd = { kind: "turn_end", id: "end:turn-1:4", turnId: "turn-1", seq: 4, error: null } as unknown as Block;
  const failedEnd = { kind: "turn_end", id: "end:turn-1:4", turnId: "turn-1", seq: 4, error: "Rate limited." } as unknown as Block;
  const row = notice(2, "Rate limited. Retrying in 13 s (attempt 1 of 10).", "provider_retry", "rate_limit");
  expect(foldRetryNotices([row, assistant]).map((block) => block.kind)).toEqual(["assistant"]);
  expect(foldRetryNotices([row, cleanEnd]).map((block) => block.kind)).toEqual(["turn_end"]);
  expect(foldRetryNotices([row, failedEnd]).map((block) => block.kind)).toEqual(["notice", "turn_end"]);
  // Output in another turn does not clear this turn's row.
  const other = { kind: "assistant", id: "message-2#0", turnId: "turn-2", seq: 3, origin: { kind: "root" } } as unknown as Block;
  expect(foldRetryNotices([row, other]).map((block) => block.kind)).toEqual(["notice", "assistant"]);
});
