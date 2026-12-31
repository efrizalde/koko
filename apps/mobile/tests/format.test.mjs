import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { count, editedFilesLabel, formatUsd, nameList, turnFooterText } from "../src/state/format.ts";
import { workDuration } from "../src/state/turnRows.ts";

const clock = (date) => `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
const turn = { at: "2026-10-24T00:37:00Z", stopReason: "completed", durationMs: 4_213_000, costUsd: 70.0823 };

test("costs show two decimals, grouped, and nothing for zero or missing", () => {
  assert.equal(formatUsd(70.0823), "$70.08");
  assert.equal(formatUsd(3.185), "$3.19");
  assert.equal(formatUsd(1234.5), "$1,234.50");
  assert.equal(formatUsd(0.004), "<$0.01");
  assert.equal(formatUsd(0), null);
  assert.equal(formatUsd(null), null);
  assert.equal(formatUsd(Number.NaN), null);
});

test("a finished turn reads time · duration · cost", () => {
  assert.equal(turnFooterText(turn, clock, workDuration), "00:37 · 1h 10m · $70.08");
  assert.equal(turnFooterText({ ...turn, durationMs: 223_000, costUsd: 3.52 }, clock, workDuration), "00:37 · 3m 43s · $3.52");
});

test("a turn that did not complete says how it ended first", () => {
  assert.equal(turnFooterText({ ...turn, stopReason: "interrupted", costUsd: null }, clock, workDuration), "Stopped · 00:37 · 1h 10m");
  assert.equal(turnFooterText({ ...turn, stopReason: "error", durationMs: 0, costUsd: 0 }, clock, workDuration), "Failed · 00:37");
  assert.equal(turnFooterText({ ...turn, stopReason: "max_turns", costUsd: null, durationMs: null }, clock, workDuration), "Turn limit reached · 00:37");
});

test("an ending this build does not know is not called a turn limit", () => {
  assert.equal(turnFooterText({ ...turn, stopReason: "refusal" }, clock, workDuration), "00:37 · 1h 10m · $70.08");
  assert.equal(turnFooterText({ ...turn, stopReason: "" }, clock, workDuration), "00:37 · 1h 10m · $70.08");
});

test("a bad timestamp drops the time instead of printing Invalid Date", () => {
  assert.equal(turnFooterText({ ...turn, at: "nope" }, clock, workDuration), "1h 10m · $70.08");
});

test("the edited-files label counts one line in the singular", () => {
  assert.equal(editedFilesLabel(false, false, 1, 1, 1), "Show edited files. 1 file edited, 1 line added, 1 removed");
  assert.equal(editedFilesLabel(true, false, 3, 42, 7), "Hide edited files. 3 files edited, 42 lines added, 7 removed");
  assert.equal(
    editedFilesLabel(false, true, 1, 1, 0),
    "Show discarded files. 1 file edited, 1 line added, 0 removed. These changes were reverted and are not in the workspace",
  );
});

test("name lists stay short and whole", () => {
  assert.equal(nameList([]), "");
  assert.equal(nameList(["Ann"]), "Ann");
  assert.equal(nameList(["Ann", "Bo"]), "Ann and Bo");
  assert.equal(nameList(["Ann", "Bo", "Ann", "Cy"]), "Ann, Bo and Cy");
  assert.equal(nameList(["Ann", "Bo", "Cy", "Di"]), "Ann, Bo and 2 others");
});

test("library show-more label says 1 more thread, not 1 more threads", () => {
  assert.equal(count(1, "more thread"), "1 more thread");
  assert.equal(count(4, "more thread"), "4 more threads");
  const library = readFileSync(new URL("../app/library.tsx", import.meta.url), "utf8");
  assert.match(library, /countLabel\(next, "more thread"\)/);
  assert.doesNotMatch(library, /\$\{next\} more threads/);
});

test("the folded paste notice says 1 line, not 1 lines", () => {
  assert.equal(count(1, "line"), "1 line");
  assert.equal(count(2, "line"), "2 lines");
  assert.equal(count(1234, "line"), "1,234 lines");
  const composer = readFileSync(new URL("../src/features/Composer.tsx", import.meta.url), "utf8");
  assert.match(composer, /count\(pasteNotice\.lines, "line"\)/);
  assert.doesNotMatch(composer, /pasteNotice\.lines\.toLocaleString\(\)\} lines/);
});

test("sidebar thread counts say 1 thread, not 1 threads", () => {
  assert.equal(count(1, "thread"), "1 thread");
  assert.equal(count(2, "thread"), "2 threads");
  assert.equal(count(1, "more thread"), "1 more thread");
  assert.equal(count(4, "more thread"), "4 more threads");
  const sidebar = readFileSync(new URL("../src/features/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /countLabel\(count, "thread"\)/);
  assert.match(sidebar, /countLabel\(hidden, "more thread"\)/);
  assert.doesNotMatch(sidebar, /\$\{(?:count|hidden)\} (?:more )?threads/);
});

test("count phrases say 1 token and group larger counts", () => {
  assert.equal(count(1, "token"), "1 token");
  assert.equal(count(0, "token"), "0 tokens");
  assert.equal(count(1234, "token"), "1,234 tokens");
});
