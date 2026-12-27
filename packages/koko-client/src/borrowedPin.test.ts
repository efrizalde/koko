import { expect, test } from "bun:test";
import { BorrowedPins } from "./borrowedPin.ts";

test("a failed pin is not remembered, so the reconnect retry pins", async () => {
  const pins = new BorrowedPins();
  let calls = 0;
  let machineUp = false;
  const pin = async () => {
    calls += 1;
    return machineUp;
  };
  // Draft loads while the machine is away: the pin fails.
  await pins.ensure("machine-a:asset-1", pin);
  expect(calls).toBe(1);
  // The machine comes back while the draft stays open: ensure runs again.
  machineUp = true;
  await pins.ensure("machine-a:asset-1", pin);
  expect(calls).toBe(2);
  // Pinned now: later reconnects do not re-pin the same set.
  await pins.ensure("machine-a:asset-1", pin);
  expect(calls).toBe(2);
});

test("a throwing pin retries, and a changed set pins on its own", async () => {
  const pins = new BorrowedPins();
  let calls = 0;
  await pins.ensure("asset-1", async () => {
    calls += 1;
    throw new Error("daemon restarting");
  });
  await pins.ensure("asset-1", async () => {
    calls += 1;
    return true;
  });
  await pins.ensure("asset-1,asset-2", async () => {
    calls += 1;
    return true;
  });
  expect(calls).toBe(3);
});

test("one pin runs at a time per set", async () => {
  const pins = new BorrowedPins();
  let calls = 0;
  let release: (ok: boolean) => void = () => {};
  const pin = () => {
    calls += 1;
    return new Promise<boolean>((resolve) => {
      release = resolve;
    });
  };
  const first = pins.ensure("asset-1", pin);
  await pins.ensure("asset-1", pin);
  expect(calls).toBe(1);
  release(true);
  await first;
  await pins.ensure("asset-1", pin);
  expect(calls).toBe(1);
});
