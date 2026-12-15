import assert from "node:assert/strict";
import test from "node:test";
import { createTurnRows } from "../src/state/turnRows.ts";
import {
  DENSITY_MODES,
  densityBlockVisible,
  normalizeTranscriptDensity,
} from "../src/state/transcriptDensityModel.ts";

const base = { turnId: "turn-1", at: "2026-09-09T00:00:00Z", origin: { kind: "root" } };
const user = {
  ...base,
  kind: "user",
  id: "user",
  seq: 1,
  message: { parts: [{ type: "text", text: "Make the change" }] },
};
const narration = {
  ...base,
  kind: "assistant",
  id: "narration",
  messageId: "narration",
  segment: 0,
  seq: 2,
  text: "Checking the implementation.",
  thinking: "",
  complete: true,
};
const tool = {
  ...base,
  kind: "tool",
  id: "tool",
  seq: 3,
  call: { id: "tool", name: "read_file", input: {} },
  stream: "",
  output: "All source",
  complete: true,
  isError: false,
};
const answer = {
  ...base,
  kind: "assistant",
  id: "answer",
  messageId: "final",
  segment: 0,
  seq: 4,
  text: "Done.",
  thinking: "",
  complete: true,
};
const end = {
  ...base,
  kind: "turn_end",
  id: "end",
  seq: 5,
  terminalMessageId: "final",
  stopReason: "completed",
  durationMs: 83000,
  error: null,
  costUsd: null,
  usage: {},
};
const settled = [user, narration, tool, answer, end];
const content = (rows) => rows.filter((row) => row.kind === "block").map((row) => row.block);
const ids = (rows) => content(rows).map((block) => block.id);

test("an unknown saved value falls back to showing everything", () => {
  assert.deepEqual(DENSITY_MODES, ["all", "hide-successful", "hide-all", "minimal"]);
  assert.equal(normalizeTranscriptDensity("hide-all"), "hide-all");
  assert.equal(normalizeTranscriptDensity("banana"), "all");
  assert.equal(normalizeTranscriptDensity(undefined), "all");
  assert.equal(normalizeTranscriptDensity(null), "all");
});

test("visibility: successes fold away, failures and live work stay per mode", () => {
  const running = { ...tool, complete: false };
  const failed = { ...tool, isError: true };
  const task = (status) => ({ ...base, kind: "runtime_task", id: "task", seq: 3, task: { id: "task", status, kind: "shell" } });
  assert.equal(densityBlockVisible(tool, "hide-successful"), false);
  assert.equal(densityBlockVisible(running, "hide-successful"), true);
  assert.equal(densityBlockVisible(running, "hide-all"), false);
  for (const mode of ["hide-successful", "hide-all", "minimal"]) {
    assert.equal(densityBlockVisible(failed, mode), true, mode);
    assert.equal(densityBlockVisible(task("failed"), mode), true, mode);
    assert.equal(densityBlockVisible(task("interrupted"), mode), true, mode);
  }
  assert.equal(densityBlockVisible(task("running"), "hide-successful"), true);
  assert.equal(densityBlockVisible(task("running"), "hide-all"), false);
  assert.equal(densityBlockVisible(task("completed"), "hide-successful"), false);
  assert.equal(densityBlockVisible(narration, "hide-all"), true);
  assert.equal(densityBlockVisible(narration, "minimal"), false);
  assert.equal(densityBlockVisible(narration, "minimal", "narration"), true, "live reasoning stays");
});

test("minimal settled turn is prompt, final reply and footer only", () => {
  const rows = createTurnRows("thread")(settled, new Set(), "minimal");
  assert.deepEqual(ids(rows), ["user", "answer:final", "end"]);
  assert.equal(rows.some((row) => row.kind === "work"), false);
});

test("hide-all settled turn drops the tool but keeps narration behind the summary", () => {
  const project = createTurnRows("thread");
  const rows = project(settled, new Set(), "hide-all");
  assert.deepEqual(ids(rows), ["user", "answer:final", "end"]);
  assert.equal(rows.some((row) => row.kind === "work"), true);
  const opened = project(settled, new Set(["turn-1"]), "hide-all");
  assert(ids(opened).includes("narration"));
  assert.equal(ids(opened).includes("tool"), false);
});

test("hide-successful drops a settled success even when the summary is opened", () => {
  const opened = createTurnRows("thread")(settled, new Set(["turn-1"]), "hide-successful");
  assert(ids(opened).includes("narration"));
  assert.equal(ids(opened).includes("tool"), false);
});

test("a running call shows in hide-successful, hides in hide-all, and appears when it fails", () => {
  const running = { ...tool, complete: false, output: null };
  const live = [user, narration, running];
  assert(ids(createTurnRows("thread")(live, new Set(), "hide-successful")).includes("tool"));
  assert.equal(ids(createTurnRows("thread")(live, new Set(), "hide-all")).includes("tool"), false);
  const failed = { ...running, complete: true, isError: true, output: "boom" };
  for (const mode of ["hide-successful", "hide-all", "minimal"])
    assert(ids(createTurnRows("thread")([user, failed], new Set(), mode)).includes("tool"), mode);
});

test("approvals, questions and errors show in every mode", () => {
  const approval = {
    ...base,
    kind: "approval",
    id: "approval",
    seq: 3,
    approval: { id: "approval" },
    decision: null,
  };
  const error = { ...base, kind: "notice", id: "notice", seq: 4, level: "error", text: "Connection lost" };
  for (const mode of ["hide-successful", "hide-all", "minimal"]) {
    const rows = createTurnRows("thread")([user, approval, error], new Set(), mode);
    assert(ids(rows).includes("approval"), mode);
    assert(ids(rows).includes("notice"), mode);
  }
});

test("running processes follow the mode; a failed task is not left behind the summary", () => {
  const process = {
    ...base,
    kind: "runtime_task",
    id: "proc",
    seq: 3,
    task: { id: "proc", status: "running", kind: "shell" },
  };
  const live = [user, process];
  assert.equal(createTurnRows("thread")(live, new Set(), "hide-successful").some((row) => row.kind === "processes"), true);
  assert.equal(createTurnRows("thread")(live, new Set(), "hide-all").some((row) => row.kind === "processes"), false);
  const failedTask = { ...process, task: { id: "proc", status: "failed", kind: "shell" } };
  const rows = createTurnRows("thread")([user, failedTask, answer, end], new Set(), "hide-all");
  assert(ids(rows).includes("proc"));
});

test("switching density on one projector reprojects settled turns", () => {
  const project = createTurnRows("thread");
  assert.equal(project(settled, new Set(), "all").some((row) => row.kind === "work"), true);
  assert.deepEqual(ids(project(settled, new Set(), "minimal")), ["user", "answer:final", "end"]);
  assert.equal(project(settled, new Set(), "all").some((row) => row.kind === "work"), true);
});

test("the edited-files card survives quiet modes", () => {
  const edit = { ...tool, call: { id: "tool", name: "edit_file", input: { path: "a.ts" } } };
  const rows = createTurnRows("thread")([user, edit, answer, end], new Set(), "minimal");
  assert.equal(rows.some((row) => row.kind === "files"), true);
  assert.equal(ids(rows).includes("tool"), false);
});
