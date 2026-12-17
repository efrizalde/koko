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
