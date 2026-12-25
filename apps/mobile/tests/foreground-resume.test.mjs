import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { createForegroundResumeTracker, LONG_BACKGROUND_MS } = await import("../src/state/foregroundResume.ts");

test("an overlay and the first activation are not returns (#434)", () => {
  const tracker = createForegroundResumeTracker();
  assert.equal(tracker.note("active", 1_000), "none", "the first activation after launch does no reconnect work");
  assert.equal(tracker.note("inactive", 2_000), "none");
  assert.equal(tracker.note("active", 2_500), "none", "an alert that never backgrounded the app is not a return");
  assert.equal(tracker.note("active", 3_000), "none", "a repeated active event is not a second return");
});

test("a short absence probes, a long one rechecks fully (#434)", () => {
  const tracker = createForegroundResumeTracker();
  tracker.note("active", 0);
  // Out to the camera and back inside the reconnect window: probe only. The
  // inactive steps on both sides of the background do not change the stamp.
  tracker.note("inactive", 1_000);
  tracker.note("background", 1_100);
  tracker.note("inactive", 1_100 + LONG_BACKGROUND_MS - 1);
  assert.equal(tracker.note("active", 1_100 + LONG_BACKGROUND_MS - 1), "probe");
  // Away for the whole window or more: the full recheck.
  tracker.note("background", 100_000);
  assert.equal(tracker.note("active", 100_000 + LONG_BACKGROUND_MS), "full");
  tracker.note("background", 200_000);
  assert.equal(tracker.note("active", 200_000 + 10 * LONG_BACKGROUND_MS), "full", "a long suspension is never read as a brief switch");
});

test("the stamp is the first background entry, so queued code cannot shrink the absence (#434)", () => {
  const tracker = createForegroundResumeTracker();
  tracker.note("background", 10_000);
  // A repeated background event late in the absence must not move the start.
  tracker.note("background", 10_000 + LONG_BACKGROUND_MS - 1_000);
  assert.equal(tracker.note("active", 10_000 + LONG_BACKGROUND_MS + 1_000), "full");
  // The next absence starts clean, and a clock that moved backwards still
  // probes rather than doing nothing.
  tracker.note("background", 500_000);
  assert.equal(tracker.note("active", 499_000), "probe");
});
