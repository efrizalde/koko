import assert from "node:assert/strict";
import test from "node:test";
import {
  activitySummaryLine,
  asksUser,
  answerForPendingView,
  answerForQuestion,
  awaitingBody,
  canActOnThread,
  cleanSuggestions,
  isInteractivePending,
  isLongSuggestion,
  isRunningThread,
  isWorkingThread,
  joinEyebrow,
  pendingAnswerDecision,
  pendingButtonDecision,
  pendingSuggestions,
  pendingViewFor,
  relativeTimeOrEmpty,
  shortAgentName,
  SUGGESTION_SHORT_MAX,
  viewAllowsCustom,
  viewAllowsEdit,
} from "../src/features/activity/activityCardModel.ts";

const at = "2026-10-24T12:00:00Z";

const approval = (overrides = {}) => ({
  id: "approval-1",
  thread_id: "thread-1",
  turn_id: "turn-1",
  tool_name: "Bash",
  input: { command: "cd apps/mobile/android && ./gradlew assembleRelease" },
  summary: "bash: ./gradlew assembleRelease",
  suggestions: [],
  created_at: at,
  ...overrides,
});

const questionApproval = ({ custom = true, options = ["Grid", "List"], overrides = {} } = {}) =>
  approval({
    tool_name: "AskUserQuestion",
    summary: "Question",
    input: {
      questions: [
        {
          question: "Which layout?",
          multiSelect: false,
          options: options.map((label) => ({ label })),
          ...(custom ? {} : { custom: false, isOther: false }),
        },
      ],
    },
    ...overrides,
  });

const thread = (overrides = {}) => ({
  id: "thread-1",
  project_id: "project-1",
  title: "Review Android release",
  provider: { kind: "codex", instance: "default" },
  permission_mode: "supervised",
  status: "idle",
  cwd: "/repo",
  pinned: false,
  created_at: at,
  updated_at: at,
  last_seq: 1,
  ...overrides,
});

test("a shell approval becomes a compact command approval with the full command", () => {
  const view = pendingViewFor(approval());
  assert.equal(view.kind, "approval");
  assert.equal(view.body, "Run a command?");
  assert.equal(view.detail, "cd apps/mobile/android && ./gradlew assembleRelease");
  assert.equal(view.command, true);
  assert.equal(asksUser(approval()), false);
  assert.equal(asksUser(questionApproval()), true);
});

test("approvals whose details or scope do not fit the card route to the thread", () => {
  const edit = pendingViewFor(approval({
    tool_name: "Edit",
    input: { file_path: "apps/mobile/src/features/activity/ActivityCard.tsx" },
    summary: "Edit ActivityCard.tsx",
  }));
  assert.equal(edit.kind, "open");
  assert.equal(edit.label, "Open to review");

  const grant = pendingViewFor(approval({
    input: { command: "rm -rf /tmp/build", grant_root: "/" },
  }));
  assert.equal(grant.kind, "open");
  assert.equal(grant.body, "Approval needed");
  assert.equal(grant.detail, "rm -rf /tmp/build");
  assert.equal(grant.label, "Open to review");

  const network = pendingViewFor(approval({
    input: { command: "curl https://example.test", network: { host: "example.test" } },
  }));
  assert.equal(network.kind, "open");
  assert.equal(network.detail, "curl https://example.test");

  const permission = pendingViewFor(approval({
    input: { command: "git status", permission: "bash" },
  }));
  assert.equal(permission.kind, "open");
  assert.equal(permission.body, "Run a command?");
  assert.equal(permission.detail, "git status");

  const missing = pendingViewFor(approval({
    tool_name: "Bash",
    input: { title: "Run tests" },
    summary: "Run tests",
  }));
  assert.equal(missing.kind, "open");
  assert.equal(missing.label, "Open to review");
});

test("command text stays untruncated and keeps wrappers, newlines and argv scope", () => {
  const long = `cd /repo && ${"echo " + "x".repeat(300)} | tail -n 40`;
  const longView = pendingViewFor(approval({ input: { command: long } }));
  assert.equal(longView.kind, "approval");
  assert.equal(longView.detail, long);

  const nested = pendingViewFor(approval({ input: { input: { argv: undefined, cmd: ["bash", "-lc", "npm test"] } } }));
  assert.equal(nested.kind, "approval");
  assert.equal(nested.detail, "bash -lc 'npm test'");

  // An argv word keeps its grouping: spaces, shell marks and an empty word
  // must not read as separate words or a second command on the card.
  const argv = pendingViewFor(approval({
    input: { cmd: ["echo", "a; rm -rf /tmp/x", "it's", ""] },
  }));
  assert.equal(argv.kind, "approval");
  assert.equal(argv.detail, "echo 'a; rm -rf /tmp/x' 'it'\\''s' ''");

  const multiline = pendingViewFor(approval({ input: { command: "cd apps/mobile/android\n./gradlew assembleRelease" } }));
  assert.equal(multiline.kind, "approval");
  assert.equal(multiline.detail, "cd apps/mobile/android\n./gradlew assembleRelease");
});

test("single questions answer inline, while multi, secret and multi-select questions open the thread", () => {
  const single = pendingViewFor(questionApproval());
  assert.equal(single.kind, "question");
  assert.equal(single.body, "Which layout?");
  assert.equal(single.question.custom, true);
  assert.equal(isInteractivePending(single), true);

  const multi = pendingViewFor(approval({
    tool_name: "AskUserQuestion",
    input: { questions: [{ question: "First?", options: [{ label: "A" }] }, { question: "Second?", options: [{ label: "B" }] }] },
  }));
  assert.equal(multi.kind, "open");
  assert.equal(multi.label, "Open to answer 2 questions");

  const secret = pendingViewFor(approval({
    tool_name: "AskUserQuestion",
    questions: [{ id: "token", question: "Token?", options: [], multi_select: false, allow_custom: true, secret: true, attachments: false }],
  }));
  assert.equal(secret.kind, "open");
  assert.equal(secret.label, "Open to answer securely");

  const multiSelect = pendingViewFor(approval({
    tool_name: "AskUserQuestion",
    questions: [{ id: "q", question: "Pick some", options: [{ label: "A" }], multi_select: true, allow_custom: false, secret: false, attachments: false }],
  }));
  assert.equal(multiSelect.kind, "open");
  assert.equal(multiSelect.label, "Open to choose answers");
});

test("ui_* dialogs use their own compact shapes", () => {
  const select = pendingViewFor(approval({ tool_name: "ui_select", input: { title: "Where?", options: ["staging", "prod"] } }));
  assert.deepEqual(select, { kind: "ui-select", body: "Where?", options: ["staging", "prod"] });

  const text = pendingViewFor(approval({ tool_name: "ui_input", input: { title: "Reason?", placeholder: "Why" } }));
  assert.deepEqual(text, { kind: "ui-text", body: "Reason?", placeholder: "Why", multiline: true });

  const confirm = pendingViewFor(approval({ tool_name: "ui_confirm", input: { title: "Deploy now?" } }));
  assert.deepEqual(confirm, { kind: "ui-confirm", body: "Deploy now?" });
});

test("summoned, coordinator, secret and connector cards keep their full form in the thread", () => {
  assert.equal(pendingViewFor(approval({ tool_name: "koko_request_secret", summary: "Save STRIPE_KEY" })).kind, "open");
  assert.equal(pendingViewFor(approval({ tool_name: "koko_git", summary: "Push branch" })).kind, "open");
  const connector = pendingViewFor(approval({
    tool_name: "mcp_elicitation",
    input: {
      _meta: { codex_approval_kind: "mcp_tool_call", connector_name: "Computer Use", tool_params_display: [{ name: "app", value: "Finder" }] },
      message: "Allow control of Finder?",
    },
  }));
  assert.equal(connector.kind, "open");
  assert.equal(connector.body, "Allow control of Finder?");
});

test("generated suggestions never become approvals or confirmations", () => {
  const approvalView = pendingViewFor(approval());
  const confirmView = pendingViewFor(approval({ tool_name: "ui_confirm", input: { title: "Deploy?" } }));
  const openView = pendingViewFor(approval({ tool_name: "koko_request_secret", summary: "Save key" }));
  for (const view of [approvalView, confirmView, openView]) {
    assert.deepEqual(pendingSuggestions(view, ["Approve once", "Always allow"]), []);
    assert.equal(pendingAnswerDecision(approval(), view, "Approve once"), null);
  }
  assert.equal(pendingButtonDecision(approvalView, "approve-once")?.decision, "allow_once");
  assert.equal(pendingButtonDecision(approvalView, "reject")?.decision, "deny");
  assert.equal(pendingButtonDecision(confirmView, "confirm")?.response?.confirmed, true);
  assert.equal(pendingButtonDecision(confirmView, "decline")?.decision, "deny");
  assert.equal(pendingButtonDecision(approvalView, "confirm"), null);
  assert.equal(pendingButtonDecision(confirmView, "approve-once"), null);
});

test("questions keep their options, add valid predictions, and drop invalid ones", () => {
  const fixed = pendingViewFor(questionApproval({ custom: false }));
  assert.deepEqual(pendingSuggestions(fixed, ["Grid", "Write my own"]), ["Grid", "List"]);
  assert.equal(viewAllowsCustom(fixed), false);
  assert.equal(viewAllowsEdit(fixed), false);

  const custom = pendingViewFor(questionApproval({ custom: true }));
  assert.deepEqual(pendingSuggestions(custom, ["List", "Custom plan", "Custom plan", " "]), ["Grid", "List", "Custom plan"]);
  assert.equal(viewAllowsCustom(custom), true);
  assert.equal(viewAllowsEdit(custom), true);

  const freeform = pendingViewFor(approval({
    tool_name: "AskUserQuestion",
    input: { questions: [{ question: "What should I do next?", options: [], custom: true }] },
  }));
  assert.equal(freeform.kind, "question");
  assert.deepEqual(pendingSuggestions(freeform, ["Run the tests", "Run the tests", "Ship it"]), ["Run the tests", "Ship it"]);
});

test("ui-select only offers its own options; ui-text accepts cleaned predictions", () => {
  const selectView = pendingViewFor(approval({ tool_name: "ui_select", input: { title: "Where?", options: ["staging", "prod"] } }));
  assert.deepEqual(pendingSuggestions(selectView, ["prod", "somewhere else"]), ["staging", "prod"]);
  assert.equal(viewAllowsCustom(selectView), false);
  assert.equal(viewAllowsEdit(selectView), false);
  assert.equal(answerForPendingView(selectView, "prod"), "prod");
  assert.equal(answerForPendingView(selectView, "staging"), "staging");
  assert.equal(answerForPendingView(selectView, "dev"), null);

  const textView = pendingViewFor(approval({ tool_name: "ui_input", input: { title: "Why?" } }));
  assert.deepEqual(pendingSuggestions(textView, ["  Because  ", "Because"]), ["Because"]);
  assert.equal(answerForPendingView(textView, " Because "), "Because");
  assert.equal(viewAllowsCustom(textView), true);
  assert.equal(viewAllowsEdit(textView), true);
});

test("compact answers build the daemon's question payloads", () => {
  const q = questionApproval();
  const view = pendingViewFor(q);
  assert.deepEqual(pendingAnswerDecision(q, view, "Grid"), {
    decision: "submit",
    response: { answers: { "Which layout?": "Grid" } },
  });
  assert.equal(answerForQuestion(view.question, "Grid"), "Grid");
  assert.equal(answerForQuestion(view.question, "Something else"), "Something else");

  const fixed = questionApproval({ custom: false });
  assert.equal(answerForPendingView(pendingViewFor(fixed), "Something else"), null);
  assert.equal(pendingAnswerDecision(fixed, pendingViewFor(fixed), "Something else"), null);

  const selectView = pendingViewFor(approval({ tool_name: "ui_select", input: { title: "Where?", options: ["staging", "prod"] } }));
  assert.deepEqual(pendingAnswerDecision(approval(), selectView, "prod"), {
    decision: "submit",
    response: { value: "prod" },
  });
  const textView = pendingViewFor(approval({ tool_name: "ui_input", input: { title: "Why?" } }));
  assert.deepEqual(pendingAnswerDecision(approval(), textView, "Because"), {
    decision: "submit",
    response: { value: "Because" },
  });
});

test("a padded option label still answers the choice the card shows", () => {
  const padded = questionApproval({ custom: false, options: [" Grid ", "List"] });
  const view = pendingViewFor(padded);
  assert.deepEqual(pendingSuggestions(view, []), ["Grid", "List"]);
  assert.equal(answerForQuestion(view.question, "Grid"), " Grid ");
  assert.deepEqual(pendingAnswerDecision(padded, view, "Grid"), {
    decision: "submit",
    response: { answers: { "Which layout?": " Grid " } },
  });
});

test("long suggestions preview two lines; short ones stay chips", () => {
  assert.equal(isLongSuggestion("android first"), false);
  assert.equal(isLongSuggestion("a".repeat(SUGGESTION_SHORT_MAX)), false);
  assert.equal(isLongSuggestion("a".repeat(SUGGESTION_SHORT_MAX + 1)), true);
  assert.equal(isLongSuggestion("first line\nsecond line"), true);
});

test("suggestion cleaning trims, drops blanks and removes duplicates", () => {
  assert.deepEqual(cleanSuggestions(["  one  ", "", "   ", "two", " one ", 42]), ["one", "two"]);
  assert.deepEqual(cleanSuggestions(null), []);
});

test("working summaries pluralize active work and omit zeros", () => {
  assert.equal(activitySummaryLine(null), null);
  assert.equal(activitySummaryLine({ active_agents: 0, active_processes: 0, active_monitors: 0 }), null);
  assert.equal(
    activitySummaryLine({ active_agents: 1, active_processes: 2, active_monitors: 1, active_children: 1 }),
    "1 agent · 2 processes · 1 monitor · 1 delegated agent",
  );
  assert.equal(activitySummaryLine({ active_agents: 2, active_processes: 0, active_monitors: 0 }), "2 agents");
});

test("working and runnable checks follow thread status plus background activity", () => {
  const idleSummary = { active_agents: 0, active_processes: 0, active_monitors: 0 };
  const activeSummary = { active_agents: 0, active_processes: 1, active_monitors: 0 };
  assert.equal(isWorkingThread(thread({ status: "running" }), idleSummary), true);
  assert.equal(isWorkingThread(thread({ status: "awaiting-approval" }), activeSummary), false);
  assert.equal(isWorkingThread(thread({ status: "failed" }), activeSummary), false);
  assert.equal(isWorkingThread(thread({ status: "idle" }), activeSummary), true);
  assert.equal(isWorkingThread(thread({ status: "idle" }), idleSummary), false);
  assert.equal(isRunningThread(thread({ status: "awaiting-approval" })), true);
  assert.equal(isRunningThread(thread({ status: "idle" })), false);
});

test("inline actions require an online, writable thread", () => {
  assert.equal(canActOnThread(thread(), true), true);
  assert.equal(canActOnThread(thread(), false), false);
  assert.equal(canActOnThread(thread({ status: "archived" }), true), false);
  for (const overrides of [
    { moved: { state: "moved" } },
    { inbound: { thread_id: "other" } },
    { read_only: true },
    { subagent: { status: "running" } },
  ]) {
    assert.equal(canActOnThread(thread(overrides), true), false);
  }
});

test("a waiting thread without its request payload explains who is waiting", () => {
  assert.equal(awaitingBody({ pending_request: "question" }), "A question is waiting for your answer.");
  assert.equal(awaitingBody({ pending_request: "approval" }), "Approval requested.");
  assert.equal(awaitingBody({ pending_child_request: "question" }), "A delegated agent asked a question.");
  assert.equal(awaitingBody({ pending_child_request: "approval" }), "A delegated agent needs your approval.");
  assert.equal(awaitingBody(null), "A request is waiting in this thread.");
});

test("card eyebrow parts skip blanks and use the harness's short name", () => {
  assert.equal(joinEyebrow(["Atlas", "  ", null, "Claude", "2m"]), "Atlas · Claude · 2m");
  assert.equal(shortAgentName("claude-code"), "Claude");
  assert.equal(shortAgentName("codex"), "Codex");
  assert.equal(shortAgentName(""), "");
  assert.equal(relativeTimeOrEmpty("not a date"), "");
  const now = Date.parse("2026-10-24T12:10:00Z");
  assert.equal(relativeTimeOrEmpty("2026-10-24T12:09:35Z", now), "Now");
  assert.equal(relativeTimeOrEmpty("2026-10-24T12:05:00Z", now), "5m");
  assert.equal(relativeTimeOrEmpty("2026-10-24T09:00:00Z", now), "3h");
});
