import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { snoozeTextMinWidth } from "../src/features/snoozeBannerModel.ts";
import { snoozeStripText } from "../../../packages/koko-client/src/snooze.ts";

const banner = readFileSync(new URL("../src/features/SnoozeBanner.tsx", import.meta.url), "utf8");

test("the strip text minimum grows with text size and stays inside a narrow phone", () => {
  assert.equal(snoozeTextMinWidth(1), 200);
  assert.equal(snoozeTextMinWidth(1.2), 240);
  // Footnote ceiling (1.6) times the largest in-app step (1.35) still fits
  // beside the 16pt moon and its 8pt gap inside 320pt with 16pt gutters.
  assert.equal(snoozeTextMinWidth(1.6 * 1.35), 260);
  assert.ok(16 + 8 + snoozeTextMinWidth(1.6 * 1.35) <= 320 - 32);
  assert.equal(snoozeTextMinWidth(0.85), 170);
  assert.equal(snoozeTextMinWidth(Number.NaN), 200);
});

test("narrow widths wrap the actions below the text instead of squeezing it", () => {
  // Moon, two gaps, and both action labels need about 186pt before text.
  // At 320pt and 390pt wide the text minimum cannot share the row, so the
  // wrapping row puts Return now and Change time underneath and the text
  // takes the full content width.
  for (const width of [320, 390]) {
    assert.ok(186 + snoozeTextMinWidth(1) > width - 32, `${width}pt wraps`);
  }
  // A wide conversation keeps the compact single row.
  assert.ok(186 + snoozeTextMinWidth(1) <= 480 - 32);
});

test("the warning is never ellipsized and both actions keep 44pt targets", () => {
  assert.match(banner, /flexWrap: "wrap"/);
  assert.doesNotMatch(banner, /numberOfLines/);
  assert.equal(banner.match(/minHeight: 44/g).length, 3);
  // Return now owns waking, so the Change time menu leaves Wake out.
  assert.match(banner, /\{ wake: false \}/);
  const now = new Date(2026, 11, 15, 12, 0).getTime();
  const until = new Date(2026, 11, 16, 11, 59).toISOString();
  assert.match(snoozeStripText({ snoozed_until: until }, now), /Sending cancels the reminder\.$/);
});
