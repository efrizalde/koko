import assert from "node:assert/strict";
import test from "node:test";
import { createTurnRows, regenerableTurnId, workDuration } from "../src/state/turnRows.ts";

const base = {
  turnId: "turn-1",
  at: "2026-09-09T00:00:00Z",
  origin: { kind: "root" },
};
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
  text: "## Done\n\n```ts\nconst result = 42;\n```",
  thinking: "Check the result carefully.",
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
const blocks = [user, narration, tool, answer, end];
const content = (rows) =>
  rows.filter((row) => row.kind === "block").map((row) => row.block);

test("a completed turn shows its final formatted answer and discloses preceding work", () => {
  const project = createTurnRows();
  const rows = project(blocks, new Set());
  const rendered = content(rows);
  assert.deepEqual(
    rendered.map((block) => block.kind),
    ["user", "assistant", "turn_end"],
  );
  assert.equal(rendered[1].text, answer.text);
  assert.equal(rendered[1].thinking, "");
  assert.equal(rows.find((row) => row.kind === "work").label, "1 step · 1m 23s");
  const expanded = project(blocks, new Set(["turn-1"]));
  assert(content(expanded).some((block) => block === narration));
  assert(content(expanded).some((block) => block === tool));
  assert(
    content(expanded).some(
      (block) =>
        block.kind === "assistant" && block.thinking === answer.thinking,
    ),
  );
  assert.equal(
    content(expanded).filter(
      (block) => block.kind === "assistant" && block.text === answer.text,
    ).length,
    1,
  );
});

test("a turn with an unreadable duration keeps its step count, without a NaN time", () => {
  const project = createTurnRows();
  const damaged = [user, narration, tool, answer, { ...end, durationMs: Number.NaN }];
  assert.equal(
    project(damaged, new Set()).find((row) => row.kind === "work").label,
    "1 step",
  );
});

test("live and partially loaded turns remain chronological until their completion arrives", () => {
  const project = createTurnRows();
  assert.deepEqual(
    content(project(blocks.slice(0, -1), new Set())),
    blocks.slice(0, -1),
  );
  assert.deepEqual(content(project([narration, tool], new Set())), [
    narration,
    tool,
  ]);
  // A history page can include a summary whose final message is on an older page.
  assert.doesNotThrow(() => project([tool, end], new Set()));
});

test("approvals, errors and continuing background work remain reachable when collapsed", () => {
  const pending = {
    ...base,
    kind: "approval",
    id: "approval",
    seq: 3,
    approval: { id: "approval" },
    decision: null,
  };
  const activeTool = { ...tool, complete: false };
  const task = {
    ...base,
    kind: "runtime_task",
    id: "task",
    seq: 3,
    task: { id: "task", status: "running" },
  };
  const error = {
    ...base,
    kind: "notice",
    id: "notice",
    seq: 3,
    level: "error",
    text: "Connection lost",
  };
  const rows = createTurnRows("thread")(
    [user, pending, activeTool, task, error, answer, end],
    new Set(),
  );
  const rendered = content(rows);
  for (const block of [pending, activeTool, error])
    assert(rendered.includes(block));
  // A process still running after its turn ended is reachable from the one processes row.
  const processes = rows.find((row) => row.kind === "processes");
  assert.deepEqual(processes.tasks, [task.task]);
  assert.equal(processes.threadId, "thread");
});

test("finished background processes fold with work while delegated agents stay visible", () => {
  const process = {
    ...base,
    kind: "runtime_task",
    id: "process",
    seq: 3,
    task: { id: "process", kind: "process", status: "completed" },
  };
  const agent = {
    ...process,
    id: "agent",
    task: { id: "agent", kind: "agent", status: "completed" },
  };
  const project = createTurnRows();
  const history = [user, process, agent, answer, end];
  const collapsed = content(project(history, new Set()));
  assert(!collapsed.includes(process));
  assert(collapsed.includes(agent));
  assert(content(project(history, new Set(["turn-1"]))).includes(process));
  const image = {
    ...base,
    kind: "image",
    id: "image",
    seq: 3,
    source: "example.png",
  };
  assert.deepEqual(content(project([narration, image], new Set())), [
    narration,
    image,
  ]);
});

test("turn expansion follows key changes even when the caller reuses a set", () => {
  const project = createTurnRows("thread");
  const keys = new Set(["other"]);
  const work = () => project(blocks, keys).find((row) => row.kind === "work");
  const folded = work();
  assert.equal(folded.expanded, false);
  assert.equal(work(), folded);
  keys.delete("other");
  keys.add("turn-1");
  const open = work();
  assert.equal(open.expanded, true);
  keys.add("unrelated");
  assert.equal(work(), open);
  keys.clear();
  assert.equal(work().expanded, false);
});

test("settled row identities and expanded work survive updates in another turn", () => {
  const project = createTurnRows();
  const open = new Set(["turn-1"]);
  const before = project(blocks, open);
  const live = {
    ...narration,
    turnId: "turn-2",
    id: "live",
    messageId: "live",
    seq: 6,
    complete: false,
  };
  const after = project([...blocks, live], open);
  for (let i = 0; i < before.length; i++) assert.equal(after[i], before[i]);
  const updated = project([...blocks, { ...live, text: "New output" }], open);
  for (let i = 0; i < before.length; i++) assert.equal(updated[i], before[i]);
});

test("large expanded work stays as individual virtual rows and folding omits its content", () => {
  const tools = Array.from({ length: 1000 }, (_, i) => ({
    ...tool,
    id: `tool-${i}`,
    seq: i + 3,
  }));
  const project = createTurnRows();
  const history = [user, ...tools, answer, end];
  assert.equal(project(history, new Set()).length, 4);
  const expanded = project(history, new Set(["turn-1"]));
  assert.equal(
    content(expanded).filter((block) => block.kind === "tool").length,
    1000,
  );
  assert.equal(new Set(expanded.map((row) => row.key)).size, expanded.length);
  assert.equal(workDuration(83000), "1m 23s");
  assert.equal(workDuration(0), "1s");
  assert.equal(workDuration(3_723_000), "1h 2m");
  assert.equal(workDuration(Number.NaN), "");
  assert.equal(workDuration(Number.POSITIVE_INFINITY), "");
});


test("live completed steps fold between narration without hiding failures or approvals", () => {
  const project = createTurnRows();
  const tools = Array.from({ length: 1000 }, (_, i) => ({ ...tool, id: `step-${i}`, seq: i + 3 }));
  const failed = { ...tool, id: "failed", seq: 1004, isError: true };
  const active = { ...tool, id: "active", seq: 1005, complete: false };
  const history = [user, narration, ...tools, failed, active];
  const rows = project(history, new Set());
  const disclosure = rows.find((row) => row.kind === "work");
  assert.equal(disclosure.label, "Read 1000 files");
  assert.deepEqual(content(rows), [user, narration, failed, active]);
  const opened = project(history, new Set([disclosure.turnId]));
  assert.equal(content(opened).length, history.length);
  assert.equal(new Set(opened.map((row) => row.key)).size, opened.length);
  assert.equal(project(history, new Set()).length, rows.length);
});


test("live agent launches and task-linked tools stay outside automatic groups", () => {
  const launch = { ...tool, id: "launch", call: { ...tool.call, name: "collaboration.spawn_agent" } };
  const linked = { ...tool, id: "linked", call: { ...tool.call, id: "linked" } };
  const task = { ...base, kind: "runtime_task", id: "task", seq: 5,
    task: { id: "task", kind: "agent", status: "running", tool_call_id: "linked" } };
  const history = [user, tool, launch, linked, task];
  // The agent task stands for the call that launched it.
  assert.deepEqual(content(createTurnRows()(history, new Set())), [user, tool, launch, task]);
});

test("only the tail segment of a running turn is still thinking", () => {
  const thought = { ...narration, id: "thought", messageId: "m1", text: "", thinking: "Plan the steps.", complete: false };
  const replied = { ...thought, id: "replied", seq: 3, thinking: "Pick an app.", text: "Opening Notes." };
  const running = { ...tool, seq: 4, complete: false };
  const tail = { ...thought, id: "tail", messageId: "m2", seq: 5, thinking: "Check the result." };
  const thinking = (rows) =>
    Object.fromEntries(rows.filter((row) => row.kind === "block").map((row) => [row.block.id, row.thinking]));

  // A tool call or another message after a reasoning segment ends its thinking,
  // even though the provider has not completed that message yet.
  assert.deepEqual(thinking(createTurnRows()([user, thought, running, tail], new Set())), {
    user: false, thought: false, tool: false, tail: true,
  });
  // Text in the same segment also means its reasoning finished.
  assert.equal(thinking(createTurnRows()([user, replied], new Set())).replied, false);
  assert.equal(thinking(createTurnRows()([user, thought], new Set())).thought, true);
  // The streaming fast path updates the same flag when text arrives in place.
  const project = createTurnRows();
  assert.equal(thinking(project([user, thought], new Set())).thought, true);
  assert.equal(thinking(project([user, { ...thought, text: "Opening Notes." }], new Set())).thought, false);
});

test("an outside-change warning stays visible after a collapsed group worktree turn", () => {
  const outside = {
    ...base,
    kind: "outside_repo_changed",
    id: "outside:6",
    seq: 6,
    repos: [{ repo: "infra", name: "infra", source_path: "/work/acme/infra", dirty_files: 2 }],
  };
  const rendered = content(createTurnRows()([...blocks, outside], new Set()));
  assert.deepEqual(
    rendered.map((block) => block.kind),
    ["user", "assistant", "turn_end", "outside_repo_changed"],
  );
});


test("a detected outside-edits row stays visible after a collapsed turn", () => {
  const outside = {
    ...base,
    kind: "outside_edits_detected",
    id: "outside-edits:6",
    seq: 6,
    edits: { files: 2, folders: ["/work/other/src"] },
  };
  const rendered = content(createTurnRows()([...blocks, outside], new Set()));
  assert.deepEqual(
    rendered.map((block) => block.kind),
    ["user", "assistant", "turn_end", "outside_edits_detected"],
  );
});

test("a running turn folds finished processes into its steps and collapses running ones into one row", () => {
  const command = (id, seq, status, kind = "process") => ({
    ...base, kind: "runtime_task", id, seq,
    task: { id, kind, status, title: `npm run ${id}`, thread_id: "thread" },
  });
  const finished = [command("a", 3, "completed"), command("b", 4, "failed"), command("c", 5, "completed")];
  const running = [command("d", 6, "running"), command("e", 7, "running"), command("f", 8, "waiting", "monitor")];
  const agent = command("g", 9, "running", "agent");
  const history = [user, narration, ...finished, ...running, agent];
  const rows = createTurnRows("thread")(history, new Set());
  // One step group for the finished ones, the agent on its own, and a single row for everything still running.
  assert.deepEqual(rows.map((row) => row.kind), ["block", "block", "work", "block", "processes"]);
  assert.deepEqual(content(rows), [user, narration, agent]);
  assert.deepEqual(rows.at(-1).tasks.map((task) => task.id), ["d", "e", "f"]);
  const group = rows.find((row) => row.kind === "work");
  const opened = createTurnRows("thread")(history, new Set([group.turnId]));
  for (const block of finished) assert(content(opened).includes(block));
  assert(content(opened).filter((block) => finished.includes(block)).every((block) =>
    opened.find((row) => row.kind === "block" && row.block === block).nested));
});

test("a running foreground command shows one row; its process joins the group once the call settles", () => {
  const command = { ...tool, id: "bash", seq: 3, call: { id: "bash", name: "Bash", input: { command: "npm test" } }, complete: false };
  const process = {
    ...base, kind: "runtime_task", id: "proc", seq: 4,
    task: { id: "proc", kind: "process", status: "running", title: "npm test", thread_id: "thread", tool_call_id: "bash" },
  };
  const monitor = {
    ...base, kind: "runtime_task", id: "watch", seq: 5,
    task: { id: "watch", kind: "monitor", status: "running", title: "watch", thread_id: "thread", tool_call_id: "elsewhere" },
  };
  const project = createTurnRows("thread");
  // The tool-call row stands for the foreground command; an unrelated running
  // monitor (its call is not in this turn) still gets the processes row.
  const live = project([user, command, process, monitor], new Set());
  assert.deepEqual(content(live), [user, command]);
  assert.deepEqual(live.find((row) => row.kind === "processes").tasks, [monitor.task]);
  // No other running process: no processes row at all beside the command row.
  assert(!project([user, command, process], new Set()).some((row) => row.kind === "processes"));
  // The call settles (backgrounded) while the process keeps running: it moves
  // into the processes row, in a live turn and after the turn ends alike.
  const settledCall = { ...command, complete: true, output: "running in background" };
  const backgrounded = project([user, settledCall, process], new Set());
  assert.deepEqual(backgrounded.find((row) => row.kind === "processes").tasks, [process.task]);
  const afterTurn = project([user, settledCall, process, answer, end], new Set());
  assert.deepEqual(afterTurn.find((row) => row.kind === "processes").tasks, [process.task]);
});

test("a finished turn that edited files gets the edited-files row; read-only turns do not", () => {
  const edit = { ...tool, id: "edit", call: { id: "edit", name: "Edit", input: { file_path: "src/a.ts", old_string: "a", new_string: "b" } } };
  const rows = createTurnRows("thread")([user, edit, answer, end], new Set());
  const files = rows.find((row) => row.kind === "files");
  assert.equal(files.turnId, "turn-1");
  assert.equal(rows.indexOf(files), rows.length - 2);
  assert(!createTurnRows("thread")(blocks, new Set()).some((row) => row.kind === "files"));
});

test("a signed-out command gets its sign-in chip on the row", () => {
  const gh = { ...tool, id: "gh", call: { id: "gh", name: "Bash", input: { command: "gh pr list" } }, output: "To get started with GitHub CLI, please run:  gh auth login" };
  const rows = createTurnRows("thread")([user, narration, gh], new Set());
  const row = rows.find((item) => item.kind === "block" && item.block === gh);
  assert.equal(row.signIn.service, "GitHub");
});


test("two or more launched agents fold into one group row where the first started", () => {
  const agent = (id, seq, status) => ({ ...base, kind: "runtime_task", id, seq, task: { id, kind: "agent", status, title: id, thread_id: "thread" } });
  const delegate = { ...tool, id: "d", seq: 6, call: { id: "d", name: "mcp__koko__koko_agent_delegate", input: { task: "Fix it", title: "Fixer" } } };
  const send = { ...tool, id: "s", seq: 7, call: { id: "s", name: "koko_thread_send", input: { thread_id: "t2", body: "Hi" } } };
  const launches = [agent("a", 3, "running"), agent("b", 4, "completed"), delegate];
  const history = [user, narration, ...launches, send];
  const rows = createTurnRows("thread")(history, new Set());
  const group = rows.find((row) => row.kind === "agents");
  assert.deepEqual(group.launches, launches);
  assert.equal(rows.filter((row) => row.kind === "agents").length, 1);
  // "Sent to" rows stay visible; launches only appear inside the open group.
  assert.deepEqual(content(rows), [user, narration, send]);
  const opened = createTurnRows("thread")(history, new Set([group.turnId]));
  assert.deepEqual(content(opened).filter((block) => launches.includes(block)), launches);
  const settled = createTurnRows("thread")([...history, answer, end], new Set());
  assert.equal(settled.filter((row) => row.kind === "agents").length, 1);
  assert(content(settled).includes(send));
});


test("settled reasoning joins the run and empty segments never become rows", () => {
  const thought = { ...narration, id: "thought", messageId: "t1", text: "", thinking: "Check the file.", complete: true };
  const blank = { ...narration, id: "blank", messageId: "t2", text: "", thinking: "", complete: true };
  const second = { ...tool, id: "tool-2", seq: 6, call: { ...tool.call, id: "tool-2" } };
  const rows = createTurnRows("thread")([user, narration, tool, thought, blank, second], new Set());
  assert.deepEqual(rows.map((row) => row.kind), ["block", "block", "work"]);
  const opened = createTurnRows("thread")([user, narration, tool, thought, blank, second], new Set([rows[2].turnId]));
  assert(!content(opened).includes(blank));
  assert(content(opened).includes(thought));
});

test("a context refresh closes its turn instead of folding into the work above the answer", () => {
  const rotation = {
    ...base,
    kind: "rotation",
    id: "rotation:r1",
    seq: 6,
    rotationId: "r1",
    pending: false,
    reason: "budget",
  };
  const project = createTurnRows("thread");
  const rows = project([...blocks, rotation], new Set());
  assert.deepEqual(
    content(rows).map((block) => block.kind),
    ["user", "assistant", "turn_end", "rotation"],
  );
  assert.equal(rows.at(-1).key, "turn-1:rotation:rotation:r1");
  // Settling swaps the block in place: the row keeps its key, the turn's other rows keep identity.
  const settled = project([...blocks, { ...rotation, handoff: "x" }], new Set());
  assert.equal(settled.at(-1).key, rows.at(-1).key);
  for (let i = 0; i < rows.length - 1; i++) assert.equal(settled[i].key, rows[i].key);
});


test("regenerate targets only the last settled, unrewound turn", () => {
  assert.equal(regenerableTurnId(blocks), "turn-1");
  // Still running: no turn_end yet.
  assert.equal(regenerableTurnId([user, narration]), null);
  // A failed turn keeps its own retry.
  assert.equal(regenerableTurnId([user, { ...end, error: "boom" }]), null);
  // A rewound turn is history, even though it settled.
  const reverted = { ...base, kind: "reverted", id: "revert:6", seq: 6, commit: "", filesRestored: false, conversation: "fresh-session" };
  assert.equal(regenerableTurnId([...blocks, reverted]), null);
  // A newer settled turn takes over.
  const user2 = { ...user, id: "user-2", turnId: "turn-2", seq: 7 };
  const end2 = { ...end, id: "end-2", turnId: "turn-2", seq: 8 };
  assert.equal(regenerableTurnId([...blocks, user2, end2]), "turn-2");
  assert.equal(regenerableTurnId([]), null);
});

test("a completed handoff shows the compaction notice without an empty response", () => {
  const notice = { ...base, kind: "notice", id: "compacted", seq: 4, level: "info", text: "Context compacted" };
  const empty = { ...answer, text: "", thinking: "" };
  const rows = createTurnRows("thread-1")([user, empty, notice, end], new Set());
  assert.ok(content(rows).some(block => block.id === notice.id));
  assert.ok(!content(rows).some(block => block.kind === "assistant"));
  assert.ok(!rows.some(row => row.kind === "work"));
});
