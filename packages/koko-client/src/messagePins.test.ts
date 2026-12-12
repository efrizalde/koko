import { describe, expect, test } from "bun:test";
import { applyMessagePinEvent, isMessagePinned, messagePinReverted, sortMessagePins } from "./messagePins.ts";
import type { MessagePin } from "./types.ts";

const pin = (message_id: string, seq: number, extra: Partial<MessagePin> = {}): MessagePin => ({
  message_id,
  turn_id: `turn-${seq}`,
  seq,
  role: "assistant",
  preview: `preview ${seq}`,
  pinned_at: "2026-12-12T00:00:00Z",
  ...extra,
});

describe("message pins", () => {
  test("sorts in transcript order", () => {
    expect(sortMessagePins([pin("b", 9), pin("a", 3)]).map((p) => p.message_id)).toEqual(["a", "b"]);
  });

  test("folds pin and unpin events idempotently", () => {
    let pins: MessagePin[] = [];
    pins = applyMessagePinEvent(pins, { kind: "message_pin_updated", message_id: "b", pinned: true, pin: pin("b", 9) });
    pins = applyMessagePinEvent(pins, { kind: "message_pin_updated", message_id: "a", pinned: true, pin: pin("a", 3) });
    expect(pins.map((p) => p.message_id)).toEqual(["a", "b"]);
    const same = applyMessagePinEvent(pins, { kind: "message_pin_updated", message_id: "a", pinned: true, pin: pin("a", 3) });
    expect(same).toBe(pins);
    pins = applyMessagePinEvent(pins, { kind: "message_pin_updated", message_id: "a", pinned: false });
    expect(pins.map((p) => p.message_id)).toEqual(["b"]);
    const noop = applyMessagePinEvent(pins, { kind: "message_pin_updated", message_id: "a", pinned: false });
    expect(noop).toBe(pins);
  });

  test("a pin event without its record changes nothing", () => {
    const pins = [pin("a", 3)];
    expect(applyMessagePinEvent(pins, { kind: "message_pin_updated", message_id: "b", pinned: true })).toBe(pins);
  });

  test("pinned and reverted checks", () => {
    const pins = [pin("a", 3), pin("b", 9, { reverted: true })];
    expect(isMessagePinned(pins, "a")).toBe(true);
    expect(isMessagePinned(pins, "c")).toBe(false);
    expect(isMessagePinned(pins, null)).toBe(false);
    expect(messagePinReverted(pins[0]!, new Set())).toBe(false);
    expect(messagePinReverted(pins[0]!, new Set(["turn-3"]))).toBe(true);
    expect(messagePinReverted(pins[1]!, new Set())).toBe(true);
  });
});
