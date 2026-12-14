// The reconnect phase model (#434), driven by a fake clock: the test advances
// `now` by hand, so grace, window, final and resume are exact, never slept.
import assert from "node:assert/strict";
import test from "node:test";
import {
  RECONNECT_SETTLING_MS,
  RECONNECT_WINDOW_MS,
  listsStayLive,
  nextPhaseChange,
  reconnectPhase,
  resumedDrop,
} from "../src/reconnectPhase.ts";

/** A fake clock the test winds forward. */
function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms) { now += ms; },
  };
}

test("a drop settles quietly, then reconnects, then reads offline after the window", () => {
  const clock = fakeClock();
  const droppedAt = clock.now();
  const phase = () => reconnectPhase({ live: false, droppedAt, now: clock.now() });
  assert.equal(phase(), "settling", "the drop itself shows nothing");
  clock.advance(RECONNECT_SETTLING_MS - 1);
  assert.equal(phase(), "settling", "still inside the grace");
  clock.advance(1);
  assert.equal(phase(), "reconnecting", "past the grace: one quiet line");
  clock.advance(RECONNECT_WINDOW_MS - RECONNECT_SETTLING_MS - 1);
  assert.equal(phase(), "reconnecting", "still inside the window");
  clock.advance(1);
  assert.equal(phase(), "offline", "the window ran out");
  assert.equal(RECONNECT_SETTLING_MS, 4_000);
  assert.equal(RECONNECT_WINDOW_MS, 15_000);
});

test("live and never-dropped machines do not enter the grace", () => {
  const clock = fakeClock();
  assert.equal(reconnectPhase({ live: true, droppedAt: clock.now() - 60_000, now: clock.now() }), "live");
  assert.equal(reconnectPhase({ live: false, now: clock.now() }), "offline", "no drop in progress: plain offline");
});

test("a final state shows at once, with no grace", () => {
  const clock = fakeClock();
  for (const droppedAt of [clock.now(), clock.now() - 1_000, undefined]) {
    assert.equal(reconnectPhase({ live: false, final: true, droppedAt, now: clock.now() }), "final");
  }
  assert.equal(reconnectPhase({ live: true, final: true, now: clock.now() }), "final", "revoked wins over a socket that still looks open");
});

test("returning to the foreground restarts the grace for a machine that is not live", () => {
  const clock = fakeClock();
  const droppedAt = clock.now() - 10 * 60_000; // suspended for ten minutes
  assert.equal(reconnectPhase({ live: false, droppedAt, now: clock.now() }), "offline");
  const resumed = resumedDrop({ live: false, droppedAt, now: clock.now() });
  assert.equal(resumed, clock.now(), "the suspended stretch does not count");
  assert.equal(reconnectPhase({ live: false, droppedAt: resumed, now: clock.now() }), "settling");
  clock.advance(RECONNECT_SETTLING_MS);
  assert.equal(reconnectPhase({ live: false, droppedAt: resumed, now: clock.now() }), "reconnecting");
  // Live and final machines keep their drop time: no restart hides a final state.
  assert.equal(resumedDrop({ live: true, droppedAt, now: clock.now() }), droppedAt);
  assert.equal(resumedDrop({ live: false, final: true, droppedAt, now: clock.now() }), droppedAt);
});

test("the next phase change is one timer away, and lists stay through settling and reconnecting", () => {
  const clock = fakeClock();
  const droppedAt = clock.now();
  assert.equal(nextPhaseChange({ live: false, droppedAt, now: clock.now() }), droppedAt + RECONNECT_SETTLING_MS);
  clock.advance(RECONNECT_SETTLING_MS);
  assert.equal(nextPhaseChange({ live: false, droppedAt, now: clock.now() }), droppedAt + RECONNECT_WINDOW_MS);
  clock.advance(RECONNECT_WINDOW_MS);
  assert.equal(nextPhaseChange({ live: false, droppedAt, now: clock.now() }), undefined, "offline changes only on an event");
  assert.equal(nextPhaseChange({ live: true, now: clock.now() }), undefined);
  assert.equal(nextPhaseChange({ live: false, final: true, droppedAt, now: clock.now() }), undefined);
  assert.deepEqual(
    ["live", "settling", "reconnecting", "offline", "final"].map(listsStayLive),
    [true, true, true, false, false],
  );
});
