import { expect, test } from "bun:test";
import { draftCarryTarget, inboundBanner, threadTakesMessages } from "./continueOn.ts";
import { parseThreadLink } from "./forkMachine.ts";

const inbound = { machine_id: "machine-1", thread_id: "01900000-0000-7000-8000-000000000009", title: "Caller" };

test("an inbound record thread gets a banner naming the calling machine", () => {
  const banner = inboundBanner({ inbound }, "studio-mac");
  expect(banner?.text).toBe("This thread records tool calls from studio-mac.");
  expect(banner?.machineName).toBe("studio-mac");
  expect(banner?.composerLocked).toBe(true);
  expect(banner?.open.label).toBe("Open the calling thread");
  expect(parseThreadLink(banner!.open.href)).toEqual({ machineId: "machine-1", threadId: "01900000-0000-7000-8000-000000000009" });
});

test("without a known machine name the banner stays generic", () => {
  expect(inboundBanner({ inbound })?.text).toBe("This thread records tool calls from another machine.");
  expect(inboundBanner({ inbound: null })).toBeNull();
  expect(inboundBanner(null)).toBeNull();
  expect(inboundBanner(undefined)).toBeNull();
});

test("inbound threads take no messages, ordinary threads do", () => {
  expect(threadTakesMessages({ inbound })).toBe(false);
  expect(threadTakesMessages({ inbound: null })).toBe(true);
  expect(threadTakesMessages(null)).toBe(true);
});

test("a draft carries only once the move finished and the target confirmed the continued thread", () => {
  const moved = { peer: "machine-2", peer_thread_id: "thread-2", operation_id: "op-1" };
  expect(draftCarryTarget({ moved: { ...moved, state: "departed" } })).toEqual({
    threadId: "thread-2",
    machineId: "machine-2",
    operationId: "op-1",
  });
  // Still departing: the move may fail or be kept here, so the draft stays put.
  expect(draftCarryTarget({ moved: { ...moved, state: "departing" } })).toBeNull();
  expect(draftCarryTarget({ moved: { ...moved, state: "departing", uncertain: true } })).toBeNull();
  // Departed but unconfirmed, arrived, and ordinary threads carry nothing.
  expect(draftCarryTarget({ moved: { ...moved, state: "departed", peer_thread_id: null } })).toBeNull();
  expect(draftCarryTarget({ moved: { ...moved, state: "arrived" } })).toBeNull();
  expect(draftCarryTarget({ moved: null })).toBeNull();
  expect(draftCarryTarget(null)).toBeNull();
  expect(draftCarryTarget(undefined)).toBeNull();
});
