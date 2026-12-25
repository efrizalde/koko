import assert from "node:assert/strict";
import test from "node:test";
import { startForegroundInterval } from "../src/ui/foregroundClock.ts";

// A fake app state and timer registry, so the test counts live timers the
// way the acceptance criteria ask: none in the background, one in front.
function harness(currentState = "active") {
  const listeners = new Set();
  const timers = new Map();
  let nextId = 1;
  const appState = {
    currentState,
    addEventListener: (_type, listener) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };
  const fakeTimers = {
    setInterval: (callback, periodMs) => {
      const id = nextId++;
      timers.set(id, { callback, periodMs });
      return id;
    },
    clearInterval: (id) => timers.delete(id),
  };
  return {
    appState,
    fakeTimers,
    timerCount: () => timers.size,
    periods: () => [...timers.values()].map((timer) => timer.periodMs),
    fire: () => [...timers.values()].forEach((timer) => timer.callback()),
    emit: (state) => {
      appState.currentState = state;
      [...listeners].forEach((listener) => listener(state));
    },
    listenerCount: () => listeners.size,
  };
}

test("foreground cadence is unchanged and background leaves no timer", () => {
  const h = harness();
  let ticks = 0;
  const stop = startForegroundInterval(60_000, () => ticks++, h.appState, h.fakeTimers);
  assert.equal(h.timerCount(), 1);
  assert.deepEqual(h.periods(), [60_000]);
  h.fire();
  h.fire();
  assert.equal(ticks, 2, "ticks run on the normal cadence in the foreground");
  h.emit("background");
  assert.equal(h.timerCount(), 0, "backgrounding clears the clock timer");
  h.fire();
  assert.equal(ticks, 2, "nothing ticks while backgrounded");
  stop();
  assert.equal(h.listenerCount(), 0);
});

test("returning to the foreground refreshes at once, then resumes", () => {
  const h = harness();
  let ticks = 0;
  const stop = startForegroundInterval(1000, () => ticks++, h.appState, h.fakeTimers);
  h.emit("inactive");
  assert.equal(h.timerCount(), 0);
  h.emit("background");
  assert.equal(h.timerCount(), 0);
  h.emit("active");
  assert.equal(ticks, 1, "the shown time refreshes immediately on return");
  assert.equal(h.timerCount(), 1, "the normal cadence resumes");
  h.emit("active");
  assert.equal(ticks, 1, "a repeated active event does not refresh again");
  assert.equal(h.timerCount(), 1, "and never stacks a second timer");
  stop();
  assert.equal(h.timerCount(), 0, "stopping clears the timer");
});

test("starting in the background runs nothing until the first return", () => {
  const h = harness("background");
  let ticks = 0;
  const stop = startForegroundInterval(30_000, () => ticks++, h.appState, h.fakeTimers);
  assert.equal(h.timerCount(), 0);
  h.emit("active");
  assert.equal(ticks, 1);
  assert.deepEqual(h.periods(), [30_000]);
  stop();
});
