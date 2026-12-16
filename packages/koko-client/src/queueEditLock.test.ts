import { expect, test } from "bun:test";
import { PendingQueueUnlocks, type QueueEditReceipt } from "./queueEditLock.ts";

const receipt = (session: string): QueueEditReceipt => ({
  thread_id: "t",
  id: "m",
  session_id: session,
  queue_version: "v1",
});

test("a dropped unlock is resent alone and settles on the daemon's answer", async () => {
  const pending = new PendingQueueUnlocks();
  pending.add(receipt("s1"));
  const sent: string[] = [];
  // Still offline: the receipt stays for the next reconnect.
  await pending.flush(async (r) => {
    sent.push(r.session_id);
    throw new Error("offline");
  });
  expect(pending.size).toBe(1);
  // Reconnected: only the unlock goes out again, then nothing is left.
  await pending.flush(async (r) => {
    sent.push(r.session_id);
    return { released: true };
  });
  expect(sent).toEqual(["s1", "s1"]);
  expect(pending.size).toBe(0);
  await pending.flush(async (r) => {
    sent.push(r.session_id);
  });
  expect(sent).toEqual(["s1", "s1"]);
});

test("a stale receipt settles instead of retrying forever", async () => {
  const pending = new PendingQueueUnlocks();
  pending.add(receipt("s1"));
  // The daemon answered: the queue moved on, this unlock changed nothing.
  await pending.flush(async () => ({ released: false }));
  expect(pending.size).toBe(0);
});

test("overlapping reconnect and foreground flushes send each unlock once", async () => {
  const pending = new PendingQueueUnlocks();
  pending.add(receipt("s1"));
  pending.add(receipt("s2"));
  const sent: string[] = [];
  const send = async (r: QueueEditReceipt) => {
    sent.push(r.session_id);
    return { released: true };
  };
  await Promise.all([pending.flush(send), pending.flush(send)]);
  expect(sent).toEqual(["s1", "s2"]);
  expect(pending.size).toBe(0);
});
