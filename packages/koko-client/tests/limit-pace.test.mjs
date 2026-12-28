import assert from "node:assert/strict";
import test from "node:test";
import { limitPace } from "../src/limitPace.ts";

const now = Date.UTC(2026, 10, 19, 15, 0, 0);
const hours = (h) => now / 1000 + h * 3600;
const fiveHour = (used, resetsInHours) => ({ name: "5-hour", used_percent: used, window_minutes: 300, resets_at: hours(resetsInHours) });

// The values desktop drew before the math moved to the shared client; mobile now draws the same.
test("the even-pace mark and its words compare usage with the time left in the window", () => {
  // 40% through the window, 30% used: 10 points in reserve, the mark at 60% left.
  assert.deepEqual(limitPace(fiveHour(30, 3), now), { evenLeft: 60, label: "10% in reserve", short: false });
  // Spending at the window's pace exactly.
  assert.deepEqual(limitPace(fiveHour(40, 3), now), { evenLeft: 60, label: "On pace", short: false });
  // 80% used 40% through: at this rate it runs out in 30 minutes, before the reset.
  assert.deepEqual(limitPace(fiveHour(80, 3), now), { evenLeft: 60, label: "Runs out in 30m", short: true });
  assert.deepEqual(limitPace(fiveHour(100, 3), now), { evenLeft: 60, label: "Limit reached", short: true });
  // Over-reported usage is clamped like the bar.
  assert.deepEqual(limitPace(fiveHour(140, 3), now), { evenLeft: 60, label: "Limit reached", short: true });
  // Weekly windows project in days.
  const weekly = { name: "Weekly", used_percent: 60, window_minutes: 10080, resets_at: hours(24 * 5) };
  assert.equal(limitPace(weekly, now)?.label, "Runs out in 1d 8h");
});

test("no mark without a window and a reset ahead, or in a window's first 5%", () => {
  assert.equal(limitPace({ ...fiveHour(10, 3), resets_at: null }, now), null);
  assert.equal(limitPace({ ...fiveHour(10, 3), window_minutes: null }, now), null);
  assert.equal(limitPace(fiveHour(10, -1), now), null);
  assert.equal(limitPace(fiveHour(10, 6), now), null);
  assert.equal(limitPace(fiveHour(1, 4.9), now), null);
  assert.equal(limitPace({ ...fiveHour(10, 3), used_percent: Number.NaN }, now), null);
  // An unreadable reset time or clock slips past comparisons as NaN, and an
  // endless window would read as fully elapsed. None of them has a pace.
  assert.equal(limitPace({ ...fiveHour(10, 3), resets_at: Number.NaN }, now), null);
  assert.equal(limitPace(fiveHour(10, 3), Number.NaN), null);
  assert.equal(limitPace({ ...fiveHour(10, 3), window_minutes: Number.POSITIVE_INFINITY }, now), null);
  assert.equal(limitPace({ ...fiveHour(10, 3), window_minutes: -300 }, now), null);
});
