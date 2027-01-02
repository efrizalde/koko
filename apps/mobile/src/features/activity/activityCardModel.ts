// Pure view rules for Home's activity cards: what a thread is waiting on, which compact
// responses are safe in place, and which generated suggestions never become approvals.
import { relativeTime } from "../../state/threadList.ts";
import { approvalHeadline, toolLine } from "../../../../../packages/koko-client/src/toolActivity.ts";
import {
  array,
  connectorApproval,
  isUserInput,
  questionResponse,
  questionsFor,
  record,
  string,
  type QuestionSpec,
} from "../../../../../packages/koko-client/src/userInput.ts";
import {
  COORDINATOR_BRIEF_TOOL,
  COORDINATOR_NOTES_TOOL,
  COORDINATOR_SETTINGS_TOOL,
  LEAD_GIT_TOOL,
  LOGIN_REQUEST_TOOL,
  PERMISSION_REQUEST_TOOL,
  PICK_REQUEST_TOOL,
  PROMPT_REQUEST_TOOL,
  SECRET_REQUEST_TOOL,
  VISUAL_ANSWER_TOOL,
  providerDisplayName,
  type ApprovalDecision,
  type ApprovalRequest,
  type Thread,
  type ThreadActivitySummary,
} from "../../../../../packages/koko-client/src/types.ts";

/** Characters before a suggestion is treated as a long preview (two lines, not a chip). */
export const SUGGESTION_SHORT_MAX = 28;

/** A pending request's compact shape. `open` is for cards whose full form belongs in the thread. */
export type PendingView =
  | { kind: "approval"; body: string; detail?: string; command?: boolean }
  | { kind: "question"; body: string; question: QuestionSpec }
  | { kind: "ui-select"; body: string; options: readonly string[] }
  | { kind: "ui-text"; body: string; placeholder: string; multiline: boolean }
  | { kind: "ui-confirm"; body: string }
  | { kind: "open"; body: string; label: string; detail?: string; command?: boolean };

export type ActivityCardKind = "pending" | "waiting" | "working" | "failed" | "settled";

/** Pending views that answer directly in the card (options or text). */
export type InteractivePendingView = Extract<PendingView, { kind: "question" | "ui-select" | "ui-text" }>;

export type PendingDecisionKind = "approve-once" | "reject" | "confirm" | "decline";

type QuestionApproval = Pick<ApprovalRequest, "tool_name" | "input" | "questions">;

/** Request cards whose own UI is required (secret, permission, picker, sign-in, coordinator forms). */
const OPEN_ONLY_TOOLS = new Set<string>([
  SECRET_REQUEST_TOOL,
  PICK_REQUEST_TOOL,
  LOGIN_REQUEST_TOOL,
  PROMPT_REQUEST_TOOL,
  PERMISSION_REQUEST_TOOL,
  VISUAL_ANSWER_TOOL,
  COORDINATOR_BRIEF_TOOL,
  COORDINATOR_SETTINGS_TOOL,
  COORDINATOR_NOTES_TOOL,
  LEAD_GIT_TOOL,
]);

function meaningfulSummary(approval: Pick<ApprovalRequest, "summary" | "tool_name">): string {
  const summary = approval.summary.trim();
  return summary && summary !== approval.tool_name ? summary : "";
}

const NESTED_INPUT_KEYS = ["raw", "raw_input", "rawInput", "input", "arguments", "args", "params", "item", "data", "call"] as const;

// One argv word as shell text: a word that needs no quoting stays bare, and
// any other word is single-quoted so its spaces and shell marks stay inside
// the one argument they belong to.
const quoteArg = (part: string) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`;

/** The full command in any provider wrapper, with its working-directory hops and pipes intact. */
function fullCommandFrom(input: unknown, depth = 0): string {
  if (depth > 4) return "";
  const current = record(input);
  for (const key of ["command", "cmd"] as const) {
    const value = current[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every((part): part is string => typeof part === "string")) {
      if (value.some((part) => part.trim())) return value.map(quoteArg).join(" ");
    }
  }
  for (const key of NESTED_INPUT_KEYS) {
    if (current[key] === undefined || current[key] === null) continue;
    const nested = fullCommandFrom(current[key], depth + 1);
    if (nested) return nested;
  }
  return "";
}

/** A grant riding along a command (a write root or network host) is scope the compact card cannot show. */
function hasExtraScope(input: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  const current = record(input);
  if (!Object.keys(current).length) return false;
  if (string(current.grant_root).trim()) return true;
  if (string(record(current.network).host).trim()) return true;
  if (string(current.permission).trim()) return true;
  for (const key of NESTED_INPUT_KEYS) {
    if (current[key] === undefined || current[key] === null) continue;
    if (hasExtraScope(current[key], depth + 1)) return true;
  }
  return false;
}

/** How a pending approval can be shown and answered without opening the thread. */
export function pendingViewFor(approval: ApprovalRequest): PendingView {
  const call = { id: approval.id, name: approval.tool_name, input: approval.input };
  const connector = connectorApproval(approval);
  if (connector) {
    return {
      kind: "open",
      body: connector.message || meaningfulSummary(approval) || `Allow ${connector.connector}?`,
      label: "Open to respond",
    };
  }
  const input = record(approval.input);
  if (approval.tool_name === "ui_confirm") {
    return {
      kind: "ui-confirm",
      body: string(input.title) || string(input.prompt) || meaningfulSummary(approval) || "Confirm this action?",
    };
  }
  if (approval.tool_name === "ui_select") {
    const options = array(input.options)
      .map((option) => (typeof option === "string" ? option : string(record(option).label)))
      .map((option) => option.trim())
      .filter(Boolean);
    if (!options.length) {
      return {
        kind: "open",
        body: string(input.title) || string(input.prompt) || meaningfulSummary(approval) || "Choose an option",
        label: "Open to choose",
      };
    }
    return {
      kind: "ui-select",
      body: string(input.title) || string(input.prompt) || meaningfulSummary(approval) || "Choose an option",
      options,
    };
  }
  if (approval.tool_name === "ui_input" || approval.tool_name === "ui_editor") {
    return {
      kind: "ui-text",
      body: string(input.title) || string(input.prompt) || meaningfulSummary(approval) || "Your answer",
      placeholder: string(input.placeholder) || "Write your answer",
      multiline: true,
    };
  }
  if (approval.tool_name === "mcp_elicitation") {
    return {
      kind: "open",
      body: string(input.message) || meaningfulSummary(approval) || "Complete this form",
      label: "Open to answer",
    };
  }
  const questions = questionsFor(approval);
  if (questions.length) {
    if (questions.length > 1) {
      return {
        kind: "open",
        body: questions[0]!.title || "Answer the questions",
        label: `Open to answer ${questions.length} questions`,
      };
    }
    const question = questions[0]!;
    if (question.multiple) {
      return { kind: "open", body: question.title || "Choose answers", label: "Open to choose answers" };
    }
    if (question.secret) {
      return { kind: "open", body: question.title || "Answer privately", label: "Open to answer securely" };
    }
    if (!question.options.length && !question.custom) {
      return { kind: "open", body: question.title || "Answer the question", label: "Open to answer" };
    }
    return { kind: "question", body: question.title || "Question from the agent", question };
  }
  if (isUserInput(approval)) {
    return {
      kind: "open",
      body: meaningfulSummary(approval) || "Answer in the thread",
      label: "Open to answer",
    };
  }
  if (OPEN_ONLY_TOOLS.has(approval.tool_name)) {
    return {
      kind: "open",
      body: meaningfulSummary(approval) || "Open this request to respond.",
      label: "Open to respond",
    };
  }
  const activity = toolLine(call, false);
  const headline = approvalHeadline(call, connector);
  const command = fullCommandFrom(approval.input);
  const commandDetail = command ? { detail: command, command: true } : {};
  // Only a command whose full text and scope fit on the card gets one-tap Approve once.
  // Edits, plans, permission grants and wrapped inputs open the thread for review.
  if (activity.kind !== "command" || !command) {
    return { kind: "open", body: headline, label: "Open to review", ...commandDetail };
  }
  if (hasExtraScope(approval.input)) {
    return { kind: "open", body: headline, label: "Open to review", ...commandDetail };
  }
  return { kind: "approval", body: headline, ...commandDetail };
}

/** A request that asks the user a question or form, rather than a yes/no tool approval. */
export function asksUser(approval: ApprovalRequest): boolean {
  return isUserInput(approval) && !connectorApproval(approval);
}

/** A pending request the card can answer inline. */
export function isInteractivePending(view: PendingView | null | undefined): view is InteractivePendingView {
  return !!view && (view.kind === "question" || view.kind === "ui-select" || view.kind === "ui-text");
}

/** Trim, drop blanks, and remove duplicates while preserving order. */
export function cleanSuggestions(suggestions: readonly string[] | undefined | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of suggestions ?? []) {
    if (typeof raw !== "string") continue;
    const text = raw.trim();
    const key = text.replace(/\s+/g, " ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** A long reply is reviewed before sending; short replies require a brief hold. */
export function isLongSuggestion(text: string): boolean {
  const value = text.trim();
  return value.includes("\n") || [...value].length > SUGGESTION_SHORT_MAX;
}

/** The answer a single-select question accepts for `text`, or null when it accepts no such answer. */
export function answerForQuestion(
  question: Pick<QuestionSpec, "options" | "custom">,
  text: string,
): string | null {
  const value = text.trim();
  if (!value) return null;
  // The card shows each option trimmed, so a label padded by the agent still
  // matches the choice that was tapped; the exact label is what sends.
  const option = question.options.find((candidate) => candidate.label.trim() === value);
  if (option) return option.label;
  return question.custom ? value : null;
}

/** The exact answer a compact view can submit for `text`, or null for views that need the full card. */
export function answerForPendingView(view: PendingView, text: string): string | null {
  const value = text.trim();
  if (!value) return null;
  if (view.kind === "question") return answerForQuestion(view.question, value);
  if (view.kind === "ui-select") return view.options.includes(value) ? value : null;
  if (view.kind === "ui-text") return value;
  return null;
}

/**
 * Suggested choices for a compact view. Approval, confirmation and open-only views never
 * receive generated suggestions: a suggestion must never approve or confirm anything.
 * Questions keep their own options first, then valid predictions.
 */
export function pendingSuggestions(view: PendingView, suggestions: readonly string[] | undefined): string[] {
  const provided = cleanSuggestions(suggestions);
  if (view.kind === "question") {
    const choices: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string) => {
      const value = raw.trim();
      if (!value || seen.has(value)) return;
      seen.add(value);
      choices.push(value);
    };
    for (const option of view.question.options) add(option.label);
    for (const suggestion of provided) if (answerForQuestion(view.question, suggestion) !== null) add(suggestion);
    return choices;
  }
  if (view.kind === "ui-select") {
    const choices: string[] = [];
    for (const option of view.options) if (!choices.includes(option)) choices.push(option);
    return choices;
  }
  if (view.kind === "ui-text") return provided;
  return [];
}

/** The decision for a compact answer (`question`, `ui-select`, `ui-text`); null when invalid/unavailable. */
export function pendingAnswerDecision(
  approval: QuestionApproval,
  view: PendingView,
  text: string,
): ApprovalDecision | null {
  const value = answerForPendingView(view, text);
  if (value === null) return null;
  if (view.kind === "question") {
    return { decision: "submit", response: questionResponse(approval, [[value]]) };
  }
  if (view.kind === "ui-select" || view.kind === "ui-text") {
    return { decision: "submit", response: { value } };
  }
  return null;
}

/** The explicit decision for an approval or confirmation button; suggestions cannot reach here. */
export function pendingButtonDecision(view: PendingView, kind: PendingDecisionKind): ApprovalDecision | null {
  if (view.kind === "approval" && kind === "approve-once") return { decision: "allow_once" };
  if (view.kind === "approval" && kind === "reject") return { decision: "deny" };
  if (view.kind === "ui-confirm" && kind === "confirm") {
    return { decision: "submit", response: { confirmed: true } };
  }
  if (view.kind === "ui-confirm" && kind === "decline") return { decision: "deny" };
  return null;
}

/** Whether a compact view may offer a custom text field (options-only pickers may not). */
export function viewAllowsCustom(view: PendingView): boolean {
  if (view.kind === "question") return view.question.custom;
  return view.kind === "ui-text";
}

/** Whether a suggestion can be edited before sending without becoming an invalid option. */
export function viewAllowsEdit(view: PendingView): boolean {
  if (view.kind === "question") return view.question.custom;
  return view.kind === "ui-text";
}

/** The status counts under a working card, e.g. "1 agent · 2 processes". */
export function activitySummaryLine(
  summary: Pick<ThreadActivitySummary, "active_agents" | "active_processes" | "active_monitors" | "active_children"> | null | undefined,
): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  const add = (count: number | undefined, one: string, other: string) => {
    if (count && count > 0) parts.push(`${count} ${count === 1 ? one : other}`);
  };
  add(summary.active_agents, "agent", "agents");
  add(summary.active_processes, "process", "processes");
  add(summary.active_monitors, "monitor", "monitors");
  add(summary.active_children, "delegated agent", "delegated agents");
  return parts.length ? parts.join(" · ") : null;
}

/** A thread whose run or background work is active. */
export function isWorkingThread(
  thread: Pick<Thread, "status">,
  summary: Pick<ThreadActivitySummary, "active_agents" | "active_processes" | "active_monitors" | "active_children"> | null | undefined,
): boolean {
  if (thread.status === "running") return true;
  if (thread.status === "awaiting-approval" || thread.status === "failed" || thread.status === "archived") return false;
  return !!summary && summary.active_agents + summary.active_processes + summary.active_monitors + (summary.active_children ?? 0) > 0;
}

/** A running turn (including one blocked on an approval). */
export function isRunningThread(thread: Pick<Thread, "status">): boolean {
  return thread.status === "running" || thread.status === "awaiting-approval";
}

/** Whether the card may send replies or stop the thread in place. */
export function canActOnThread(
  thread: Pick<Thread, "status" | "moved" | "inbound" | "read_only" | "subagent">,
  online: boolean,
): boolean {
  if (!online) return false;
  if (thread.status === "archived") return false;
  if (thread.moved || thread.inbound || thread.read_only || thread.subagent) return false;
  return true;
}

/** What a waiting thread says when its approval detail has not reached this phone yet. */
export function awaitingBody(
  summary: Pick<ThreadActivitySummary, "pending_request" | "pending_child_request"> | null | undefined,
): string {
  if (summary?.pending_request === "question") return "A question is waiting for your answer.";
  if (summary?.pending_request === "approval") return "Approval requested.";
  if (summary?.pending_child_request === "question") return "A delegated agent asked a question.";
  if (summary?.pending_child_request === "approval") return "A delegated agent needs your approval.";
  return "A request is waiting in this thread.";
}

/** "Studio Mac" style eyebrow: omit absent parts, join with a middle dot. */
export function joinEyebrow(parts: readonly (string | null | undefined)[]): string {
  return parts
    .map((part) => part?.trim())
    .filter((part): part is string => !!part)
    .join(" · ");
}

/** The harness's short name for card eyebrow copy ("Claude", "Codex"). */
export function shortAgentName(kind: string | null | undefined): string {
  if (!kind) return "";
  return providerDisplayName(kind).replace(/ Code$/, "");
}

export function relativeTimeOrEmpty(at: string, now = Date.now()): string {
  return at && !Number.isNaN(Date.parse(at)) ? relativeTime(at, now) : "";
}
