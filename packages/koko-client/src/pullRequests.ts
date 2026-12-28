// Pull requests: the state a pull request is in, how its checks read, list filtering and the
// conversations a checkout or repair can use. Pure; shared by desktop, GPUIX and mobile so a
// pull request reads the same everywhere. (State and check rules moved from desktop
// views/pullRequests/prStateKind.ts and prChecks.ts.)
import type { MergeMethod, PrCheck, PrChecksSummary, PrDetailResult, Project, PullRequest, Thread } from "./types.ts";

export type PrStateKind = "open" | "draft" | "conflicts" | "merged" | "closed";

type StateInput = Pick<PullRequest, "state" | "is_draft" | "mergeable">;

/** Precedence: merged > closed > draft > conflicts > open. */
export function resolvePrStateKind(pr: StateInput, mergeStateStatus?: string | null): PrStateKind {
  const state = pr.state.toUpperCase();
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  if (pr.is_draft) return "draft";
  if (pr.mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") return "conflicts";
  return "open";
}

/** The word beside the state glyph. */
export const PR_STATE_WORDS: Record<PrStateKind, string> = {
  open: "Open",
  draft: "Draft",
  conflicts: "Has conflicts",
  merged: "Merged",
  closed: "Closed",
};

/** "Approved", "Changes requested", "Review required"; empty when GitHub gave no decision. */
export function reviewDecisionWord(decision: string | null | undefined): string {
  switch ((decision ?? "").toUpperCase()) {
    case "APPROVED":
      return "Approved";
    case "CHANGES_REQUESTED":
      return "Changes requested";
    case "REVIEW_REQUIRED":
      return "Review required";
    default:
      return "";
  }
}

// ---- header approve ----

/** Why a personal approval is not the green state, in one sentence. */
export const APPROVAL_NOT_COUNTED = "Your approval will not count toward the required review.";
export const APPROVAL_MORE_REQUIRED = "More approval is still required before this can merge.";

/**
 * What the pull request header shows for approving: the two-click Approve, Finish review
 * when a draft would be dropped, the Approved badge, "You approved" when the viewer's
 * approval does not satisfy the branch rules, or nothing. `detail` null is review
 * history not loaded yet; truncated history hides it too, so approval state is never
 * misread. An approval for an older head, or a dismissed one, offers Approve again.
 */
export type ApproveHeader =
  | { kind: "hidden" }
  | { kind: "finish" }
  | { kind: "approve"; note?: string }
  | { kind: "approved" }
  | { kind: "you-approved"; note: string };

export interface ApproveDraft {
  body: string;
  inline: readonly unknown[];
  pendingInline: unknown;
}

export function approveHeader(
  detail: Pick<PrDetailResult, "pull_request" | "head_sha" | "viewer" | "reviews_truncated"> | null | undefined,
  draft: ApproveDraft,
): ApproveHeader {
  const viewer = detail?.viewer;
  const pr = detail?.pull_request;
  if (!detail || !pr || !viewer?.can_approve || detail.reviews_truncated) return { kind: "hidden" };
  if (pr.state.toUpperCase() !== "OPEN" || pr.is_draft) return { kind: "hidden" };
  if (viewer.is_author || (viewer.login && viewer.login === pr.author)) return { kind: "hidden" };
  const approvedCurrent =
    (viewer.review_state ?? "").toUpperCase() === "APPROVED" && !!viewer.review_commit && viewer.review_commit === detail.head_sha;
  if (approvedCurrent) {
    if (!viewer.approval_counts) return { kind: "you-approved", note: APPROVAL_NOT_COUNTED };
    const decision = (pr.review_decision ?? "").toUpperCase();
    if (decision === "REVIEW_REQUIRED" || decision === "CHANGES_REQUESTED") {
      return { kind: "you-approved", note: APPROVAL_MORE_REQUIRED };
    }
    return { kind: "approved" };
  }
  // A started summary or a pending line comment routes to the composer, so the
  // two-click approval can never drop a draft.
  if (draft.body.trim() || draft.inline.length > 0 || draft.pendingInline) return { kind: "finish" };
  return viewer.approval_counts ? { kind: "approve" } : { kind: "approve", note: APPROVAL_NOT_COUNTED };
}

/** The review form's version of the same note, before any approval is submitted. */
export function approvalNote(
  detail: Pick<PrDetailResult, "pull_request" | "viewer"> | null | undefined,
): string | undefined {
  const viewer = detail?.viewer;
  if (!detail || !viewer?.can_approve || viewer.approval_counts) return undefined;
  if (detail.pull_request.state.toUpperCase() !== "OPEN" || detail.pull_request.is_draft) return undefined;
  if (viewer.is_author || (viewer.login && viewer.login === detail.pull_request.author)) return undefined;
  return APPROVAL_NOT_COUNTED;
}

// ---- checks ----

export type CheckBucket = "passed" | "failed" | "pending" | "skipped";

const FAILED = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"];

const unknownPicker = { title: "Pull and merge requests", loading: "Fetching pull and merge requests" };

/** The # picker opens before the list arrives. Use the cached, normalized origin for display only.
 * A group's primary remote cannot speak for all its members. The daemon still selects the actual provider. */
export function pullPickerLabels(project?: Pick<Project, "kind" | "repo">) {
  const host = project?.kind === "group" ? undefined : project?.repo?.remote?.split("/", 1)[0]?.toLowerCase();
  if (host?.startsWith("gitlab.")) return { title: "Merge requests", loading: "Fetching merge requests from GitLab" };
  if (host === "github.com" || host === "ssh.github.com") return { title: "Pull requests", loading: "Fetching pull requests from GitHub" };
  if (host === "bitbucket.org") return { title: "Pull requests", loading: "Fetching pull requests from Bitbucket" };
  return unknownPicker;
}

/** Each result has its own URL, even when a group spans multiple hosts. */
export function pullPickerRow(pr: Pick<PullRequest, "url" | "number" | "title">) {
  const gitlab = isGitLabMergeRequest(pr.url);
  const section = gitlab ? "Merge requests" : "Pull requests";
  const number = (gitlab ? "!" : "#") + pr.number;
  return { section, number, title: pr.title || `${section.slice(0, -1)} ${number}` };
}

export function isGitLabMergeRequest(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return /\/-\/merge_requests\/\d+\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Same rule as the daemon's `check_bucket`. Paged checks carry lower-case values. */
export function checkBucket(check: PrCheck): CheckBucket {
  const status = check.status.toUpperCase();
  const conclusion = check.conclusion.toUpperCase();
  // A StatusContext reports its state in both fields.
  if (["PENDING", "EXPECTED"].includes(conclusion)) return "pending";
  if (status && status !== "COMPLETED" && !["SUCCESS", "FAILURE", "ERROR"].includes(status)) return "pending";
  if (conclusion === "SUCCESS") return "passed";
  // A GitLab job allowed to fail is non-blocking: its failed or canceled result folds as
  // skipped/neutral, never as a failed check. The raw conclusion stays on the check.
  if (FAILED.includes(conclusion)) return check.allow_failure ? "skipped" : "failed";
  return "skipped";
}

export function summarizeChecks(checks: readonly PrCheck[]): PrChecksSummary {
  const out: PrChecksSummary = { total: checks.length, passed: 0, failed: 0, pending: 0, skipped: 0 };
  for (const check of checks) out[checkBucket(check)]++;
  return out;
}

const ORDER: Record<CheckBucket, number> = { failed: 0, pending: 1, passed: 2, skipped: 3 };
/** Failing first, then running, passed and skipped; the original order within a bucket. */
export function sortChecks(checks: readonly PrCheck[]): PrCheck[] {
  return checks
    .map((check, index) => ({ check, index, rank: ORDER[checkBucket(check)] }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.check);
}

export function checksPhrase(summary: PrChecksSummary | null | undefined): string {
  if (!summary || summary.total === 0) return "No checks reported";
  if (summary.passed === summary.total) return `All ${summary.total} passed`;
  const parts: string[] = [];
  if (summary.failed) parts.push(`${summary.failed} failing`);
  if (summary.pending) parts.push(`${summary.pending} running`);
  if (summary.passed) parts.push(`${summary.passed} passed`);
  if (summary.skipped) parts.push(`${summary.skipped} skipped`);
  return parts.join(" · ");
}

/** The checks in two or three words, for a compact row: "2 failing", "3 running", "6 passed"; null when none ran. */
export function checksBrief(summary: PrChecksSummary | null | undefined): { label: string; outcome: CheckBucket } | null {
  const outcome = checksOutcome(summary);
  if (!summary || !outcome) return null;
  if (outcome === "failed") return { label: `${summary.failed} failing`, outcome };
  if (outcome === "pending") return { label: `${summary.pending} running`, outcome };
  if (outcome === "skipped") return { label: `${summary.skipped} skipped`, outcome };
  return { label: `${summary.passed} passed`, outcome };
}

/** Accessible label for the list's CI dot, e.g. "Checks: 2 failing of 14". */
export function checksDotLabel(summary: PrChecksSummary): string {
  if (summary.failed) return `Checks: ${summary.failed} failing of ${summary.total}`;
  if (summary.pending) return `Checks: ${summary.pending} running of ${summary.total}`;
  if (summary.skipped) return `Checks: ${summary.passed} passed, ${summary.skipped} skipped`;
  return `Checks: all ${summary.total} passed`;
}

/** The one bucket a summary reads as: any failure fails, else anything running is pending. */
export function checksOutcome(summary: PrChecksSummary | null | undefined): CheckBucket | null {
  if (!summary || summary.total === 0) return null;
  if (summary.failed) return "failed";
  if (summary.pending) return "pending";
  if (summary.passed) return "passed";
  return "skipped";
}

/** Arc lengths for the ring, proportional to each bucket with a 2-unit gap between segments. */
export function ringSegments(summary: PrChecksSummary, circumference: number, gap = 2) {
  const order = ["failed", "pending", "passed", "skipped"] as const;
  const buckets = order.filter((b) => summary[b] > 0);
  const gaps = buckets.length > 1 ? gap : 0;
  const usable = circumference - gaps * buckets.length;
  let offset = 0;
  return buckets.map((bucket) => {
    const length = (summary[bucket] / summary.total) * usable;
    const segment = { bucket, length, offset };
    offset += length + gaps;
    return segment;
  });
}

// ---- check words, names and groups ----

/** "Failed", "Cancelled", "Timed out"… GitHub's conclusion in plain words; running and queued are told apart. */
export function checkWord(check: PrCheck): string {
  const status = check.status.toUpperCase();
  const conclusion = check.conclusion.toUpperCase();
  if (check.allow_failure && FAILED.includes(conclusion)) {
    return `${conclusion === "CANCELLED" ? "Cancelled" : "Failed"} · allowed to fail`;
  }
  switch (checkBucket(check)) {
    case "passed":
      return "Passed";
    case "pending":
      if (!status) return "Pending"; // a commit status: its state is the conclusion
      return ["QUEUED", "WAITING", "PENDING", "REQUESTED"].includes(status) ? "Queued" : "Running";
    case "failed":
      switch (conclusion) {
        case "CANCELLED":
          return "Cancelled";
        case "TIMED_OUT":
          return "Timed out";
        case "ACTION_REQUIRED":
          return "Needs action";
        case "STARTUP_FAILURE":
          return "Failed to start";
        case "ERROR":
          return "Error";
        default:
          return "Failed";
      }
    default:
      switch (conclusion) {
        case "NEUTRAL":
          return "Neutral";
        case "STALE":
          return "Stale";
        default:
          return "Skipped";
      }
  }
}

/** A check name without emoji and pictographs (and the joiners that hold them together). */
export function cleanCheckName(name: string): string {
  const cleaned = name
    .replace(/[\p{Extended_Pictographic}‍︎️⃣]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || name.trim();
}

/** "45s", "3m 12s", "1h 4m". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export interface CheckGroup {
  /** Stable row key. */
  key: string;
  /** The job name without its matrix suffix and emoji: "Tests". */
  label: string;
  workflow?: string;
  /** The worst bucket among its checks: failed, then running, then passed, then skipped. */
  bucket: CheckBucket;
  /** Any shard is required by the branch rules. */
  required: boolean;
  checks: PrCheck[];
  counts: PrChecksSummary;
  /** "shards 1/4 done · 1 failed" for a running sharded job, "1 of 4 shards failed" once it is done; the word ("Running", "Cancelled") for a lone check that is not green; "" otherwise. */
  detail: string;
  /** Wall-clock from the first shard's start to the last one's end (to now while running). */
  elapsedMs: number | null;
  elapsed: string;
  /** The link to open: the first failing shard, else the first. */
  url: string;
}

const GROUP_ORDER: CheckBucket[] = ["failed", "pending", "passed", "skipped"];

function baseName(name: string): string {
  const cleaned = cleanCheckName(name);
  const stripped = cleaned.replace(/\s*\([^()]*\)\s*$/, "").trim();
  return stripped || cleaned;
}

function time(value: string | undefined): number | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * Checks folded into one row per job: the shards of a matrix ("Tests (1/4)"…) share a row, and
 * rows run failed → running → passed → skipped, keeping first-seen order inside each.
 */
export function groupChecks(checks: readonly PrCheck[], now: number = Date.now()): CheckGroup[] {
  const groups = new Map<string, PrCheck[]>();
  for (const check of checks) {
    const key = `${check.workflow_name ?? ""}::${baseName(check.name)}`;
    const list = groups.get(key);
    if (list) list.push(check);
    else groups.set(key, [check]);
  }
  const out: CheckGroup[] = [];
  for (const [key, members] of groups) {
    const counts = summarizeChecks(members);
    const bucket = GROUP_ORDER.find((b) => counts[b] > 0) ?? "skipped";
    const sharded = members.length > 1;
    const done = counts.total - counts.pending;
    let detail = "";
    if (sharded) {
      // A finished job only says what failed: "shards 4/4 done · 1 failed" wrapped mid-phrase in the 296 px sidebar.
      if (counts.pending === 0 && counts.failed) detail = `${counts.failed} of ${counts.total} shards failed`;
      else if (counts.pending === 0) detail = `${counts.total} shards`;
      else detail = `shards ${done}/${counts.total} done${counts.failed ? ` · ${counts.failed} failed` : ""}`;
    } else if (bucket !== "passed") {
      detail = checkWord(members[0]);
    }
    if (sharded && members.some((m) => m.allow_failure && FAILED.includes(m.conclusion.toUpperCase()))) {
      detail = detail ? `${detail} · allowed to fail` : "allowed to fail";
    }
    const starts = members.map((m) => time(m.started_at)).filter((t): t is number => t !== null);
    const ends = members.map((m) => time(m.completed_at));
    let elapsedMs: number | null = null;
    if (starts.length > 0) {
      const finished = counts.pending === 0 && ends.every((t) => t !== null);
      const end = finished ? Math.max(...(ends as number[])) : now;
      elapsedMs = Math.max(0, end - Math.min(...starts));
    }
    out.push({
      key,
      label: baseName(members[0].name),
      workflow: members[0].workflow_name,
      bucket,
      required: members.some((m) => m.is_required === true),
      checks: members,
      counts,
      detail,
      elapsedMs,
      elapsed: elapsedMs === null ? "" : formatDuration(elapsedMs),
      url: (members.find((m) => checkBucket(m) === "failed") ?? members[0]).url,
    });
  }
  const rank = (g: CheckGroup) => GROUP_ORDER.indexOf(g.bucket);
  return out.map((group, index) => ({ group, index })).sort((a, b) => rank(a.group) - rank(b.group) || a.index - b.index).map((e) => e.group);
}

// ---- the assessment ----

export type VerdictTone = "ready" | "waiting" | "blocked" | "conflict" | "draft" | "merged" | "closed" | "unknown";
/** How loudly to colour it: green, blue, amber, red or grey. */
export type VerdictSeverity = "success" | "info" | "warning" | "danger" | "neutral";
export type BlockerKind =
  | "conflicts"
  | "behind"
  | "checks_failed"
  | "changes_requested"
  | "review_required"
  | "branch_protection"
  | "discussions"
  | "blocked_by_mr"
  | "external_checks"
  | "pipeline"
  | "provider_status";
export interface PrBlocker {
  kind: BlockerKind;
  label: string;
  severity: "warning" | "danger";
}
export type PrPrimaryKind =
  | "merge"
  | "auto_merge"
  | "cancel_auto_merge"
  | "enqueue"
  | "dequeue"
  | "update_branch"
  | "resolve_in_conversation"
  | "ready_for_review"
  | "none";
export type PrMenuKind = "merge" | "auto_merge" | "merge_admin" | "update_branch" | "cancel_auto_merge" | "dequeue" | "close";
/** `method` rides with `merge` and `auto_merge`. */
export interface PrPrimaryAction {
  kind: PrPrimaryKind;
  label: string;
  method?: MergeMethod;
}
/** `method` rides with `merge`, `auto_merge` and `merge_admin`; `destructive` asks for a confirm and a red label. */
export interface PrMenuAction {
  kind: PrMenuKind;
  label: string;
  method?: MergeMethod;
  destructive?: boolean;
}
export interface PrAssessment {
  tone: VerdictTone;
  severity: VerdictSeverity;
  /** "Ready to merge", "Waiting on 6 checks", "2 blockers". */
  title: string;
  /** One or two sentences under the title. */
  detail: string;
  blockers: PrBlocker[];
  /** What to do about it, as a clause after "Next:"; null when nothing is needed. */
  next: string | null;
  primary: PrPrimaryAction;
  menu: PrMenuAction[];
  /** The answer is not settled (GitHub is still computing mergeability): fetch the pull request again in a moment. */
  refetch: boolean;
}

export type AssessInput = Pick<PrDetailResult, "pull_request"> &
  Partial<Pick<PrDetailResult, "checks" | "merge_state_status" | "reviews" | "viewer" | "behind_by" | "merged_by" | "merge_blockers" | "merge_queue_required">>;

const KNOWN_STATES = ["CLEAN", "BLOCKED", "BEHIND", "DIRTY", "UNSTABLE", "DRAFT", "HAS_HOOKS"];
/** GitHub could merge now: nothing it requires is missing. `gh pr merge --auto` merges at once in these states, so auto-merge is never offered. */
const MERGEABLE_NOW = ["CLEAN", "HAS_HOOKS", "UNSTABLE"];
const METHOD_ORDER: MergeMethod[] = ["squash", "merge", "rebase"];
const METHOD_LABEL: Record<MergeMethod, string> = {
  squash: "Squash and merge",
  merge: "Create merge commit",
  rebase: "Rebase and merge",
};
const METHOD_VERB: Record<MergeMethod, string> = { squash: "squash and merge", merge: "merge", rebase: "rebase and merge" };
const METHOD_NEXT: Record<MergeMethod, string> = { squash: "squashes", merge: "merges", rebase: "rebases" };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

interface CheckFacts {
  total: number;
  passed: number;
  skipped: number;
  failed: number;
  pending: number;
  /** Failing or running checks that hold the merge up (required, or unknown when nothing is marked required). */
  failedBlocking: number;
  pendingBlocking: number;
  failedOptional: number;
  pendingOptional: number;
  /** There were individual checks to read, not only a summary. */
  detailed: boolean;
}

function checkFacts(input: AssessInput): CheckFacts {
  const checks = input.checks ?? [];
  if (checks.length === 0) {
    const s = input.pull_request.checks_summary;
    const base = s ?? { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 };
    return {
      ...base,
      failedBlocking: base.failed,
      pendingBlocking: base.pending,
      failedOptional: 0,
      pendingOptional: 0,
      detailed: false,
    };
  }
  // Failures and running checks block unless the rules name other checks as the required ones.
  const gitlab = isGitLabMergeRequest(input.pull_request.url);
  const anyRequired = checks.some((c) => c.is_required === true);
  const facts: CheckFacts = {
    ...summarizeChecks(checks),
    failedBlocking: 0,
    pendingBlocking: 0,
    failedOptional: 0,
    pendingOptional: 0,
    detailed: true,
  };
  for (const check of checks) {
    const bucket = checkBucket(check);
    if (bucket !== "failed" && bucket !== "pending") continue;
    const blocking = !check.allow_failure && (!(gitlab || anyRequired) || check.is_required !== false);
    if (bucket === "failed") blocking ? facts.failedBlocking++ : facts.failedOptional++;
    else blocking ? facts.pendingBlocking++ : facts.pendingOptional++;
  }
  return facts;
}

/** Minutes left on running checks, judged from how long their finished shards took. Null unless every running check can be judged. */
function estimateLeftMs(checks: readonly PrCheck[], now: number): number | null {
  const running = checks.filter((c) => checkBucket(c) === "pending");
  if (running.length === 0) return null;
  let left = 0;
  for (const check of running) {
    const started = time(check.started_at);
    if (started === null) return null;
    const durations = checks
      .filter((c) => c.workflow_name === check.workflow_name && checkBucket(c) !== "pending")
      .map((c) => {
        const a = time(c.started_at);
        const b = time(c.completed_at);
        return a !== null && b !== null && b >= a ? b - a : null;
      })
      .filter((d): d is number => d !== null);
    if (durations.length === 0) return null;
    left = Math.max(left, Math.max(...durations) - (now - started));
  }
  return left > 0 ? left : null;
}

function leftPhrase(ms: number | null): string | null {
  if (ms === null) return null;
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "less than a minute left";
  if (minutes < 90) return `about ${minutes} min left`;
  return `about ${Math.round(minutes / 60)} h left`;
}

function passedSkipped(facts: CheckFacts): string[] {
  const parts: string[] = [];
  if (facts.passed) parts.push(`${facts.passed} passed`);
  if (facts.skipped) parts.push(`${facts.skipped} skipped`);
  return parts;
}

function optionalNotes(facts: CheckFacts): string[] {
  const notes: string[] = [];
  if (facts.failedOptional) notes.push(`${plural(facts.failedOptional, "optional check")} failed`);
  if (facts.pendingOptional) notes.push(`${plural(facts.pendingOptional, "optional check")} still running`);
  return notes;
}

function preferredMethod(input: AssessInput): { methods: MergeMethod[]; preferred: MergeMethod } {
  const allowed = input.viewer?.merge_methods ?? [];
  const methods = METHOD_ORDER.filter((m) => allowed.includes(m));
  const list = methods.length > 0 ? methods : (["squash"] as MergeMethod[]);
  return { methods: list, preferred: list[0] };
}

const NONE = (label: string): PrPrimaryAction => ({ kind: "none", label });

/** A merged or closed pull request: nothing left to do. */
function finished(tone: "merged" | "closed", title: string, detail: string): PrAssessment {
  return { tone, severity: "neutral", title, detail, blockers: [], next: null, primary: NONE(""), menu: [], refetch: false };
}

/**
 * The one reading of a pull request that the verdict card, the main action, the list reason and
 * the readiness group all share. Running checks are never "failing" and nothing is "ready" while
 * something blocks it or GitHub has not yet said whether it can merge.
 */
export function assessPullRequest(input: AssessInput, now: number = Date.now()): PrAssessment {
  const pr = input.pull_request;
  const state = pr.state.toUpperCase();
  const base = pr.base || "the base branch";
  const viewer = input.viewer;
  const gitlab = isGitLabMergeRequest(pr.url);
  const request = gitlab ? "merge request" : "pull request";
  const close: PrMenuAction = { kind: "close", label: "Close " + request, destructive: true };

  if (state === "MERGED") {
    const by = input.merged_by ? `Merged by ${input.merged_by}.` : "This " + request + " was merged.";
    return finished("merged", `Merged into ${base}`, by);
  }
  if (state === "CLOSED") {
    return finished("closed", "Closed without merging", "Nobody merged this " + request + ".");
  }

  if (pr.url.startsWith("https://bitbucket.org/")) {
    return {
      tone: pr.is_draft ? "draft" : "unknown", severity: "neutral", title: pr.is_draft ? "Draft" : "Open",
      detail: "Open Bitbucket in the browser to check merge rules and merge.",
      blockers: [], next: null, primary: NONE(""), menu: [close], refetch: false,
    };
  }

  const mss = (input.merge_state_status ?? pr.merge_state_status ?? "").toUpperCase();
  const auto = pr.auto_merge ?? null;
  const facts = checkFacts(input);
  const { methods, preferred } = preferredMethod(input);

  if (pr.is_draft || mss === "DRAFT") {
    return {
      tone: "draft",
      severity: "neutral",
      title: "Draft",
      detail: "This " + request + " is a draft, so it can't merge yet.",
      blockers: [{ kind: "branch_protection", label: "It is still a draft", severity: "warning" }],
      next: "mark it ready for review when it is done",
      primary: viewer && !viewer.can_mark_ready ? NONE("Draft") : { kind: "ready_for_review", label: "Ready for review" },
      menu: [close],
      refetch: false,
    };
  }

  // ---- in the merge queue: the queue owns the merge now ----
  const queue = pr.merge_queue ?? null;
  const queueRequired = input.merge_queue_required === true;
  if (queue) {
    const pending = facts.pending;
    const eta =
      queue.estimated_time_to_merge && queue.estimated_time_to_merge > 0
        ? ` About ${Math.max(1, Math.round(queue.estimated_time_to_merge / 60))} min to merge.`
        : "";
    const stateNote =
      queue.state === "UNMERGEABLE"
        ? " GitHub says it cannot merge from the queue as it stands."
        : pending > 0
          ? ` ${plural(pending, "check")} still running.`
          : "";
    return {
      tone: "waiting",
      severity: queue.state === "UNMERGEABLE" ? "warning" : "info",
      title: `In queue · #${queue.position}`,
      detail: `Position ${queue.position} in the queue for ${base}.${stateNote}${eta}`,
      blockers: [],
      next: null,
      primary: viewer && !viewer.can_merge ? NONE("In queue") : { kind: "dequeue", label: "Remove from queue" },
      menu: [close],
      refetch: false,
    };
  }

  // ---- blockers, in the order they decide the next step ----
  const blockers: PrBlocker[] = [];
  const conflicts = pr.mergeable === "CONFLICTING" || mss === "DIRTY";
  const behind = mss === "BEHIND";
  if (conflicts) blockers.push({ kind: "conflicts", label: `Conflicts with ${base}`, severity: "danger" });
  if (behind) {
    const n = input.behind_by;
    blockers.push({
      kind: "behind",
      label: n ? `${plural(n, "commit")} behind ${base}` : `Behind ${base}`,
      severity: "warning",
    });
  }
  if (facts.failedBlocking > 0) {
    blockers.push({ kind: "checks_failed", label: `${plural(facts.failedBlocking, "check")} failed`, severity: "danger" });
  }
  const decision = (pr.review_decision ?? "").toUpperCase();
  if (decision === "CHANGES_REQUESTED") {
    const who = (input.reviews ?? []).filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.login);
    blockers.push({
      kind: "changes_requested",
      label: who.length > 0 ? `Changes requested by ${who.join(", ")}` : "Changes requested",
      severity: "danger",
    });
  } else if (decision === "REVIEW_REQUIRED") {
    blockers.push({ kind: "review_required", label: "Needs an approving review", severity: "warning" });
  }
  // Provider-named blockers (GitLab) the checks and reviews above cannot express.
  for (const named of input.merge_blockers ?? []) {
    if (named === "discussions") {
      blockers.push({ kind: "discussions", label: "Unresolved discussions", severity: "warning" });
    } else if (named === "blocked_by_mr") {
      blockers.push({ kind: "blocked_by_mr", label: "Blocked by another merge request", severity: "warning" });
    } else if (named === "external_checks") {
      if (!blockers.some((b) => b.kind === "checks_failed")) {
        blockers.push({ kind: "external_checks", label: "Required checks failed", severity: "danger" });
      }
    } else if (named === "pipeline") {
      // A failed pipeline already says this through checks_failed; a running one through waiting.
      if (!blockers.some((b) => b.kind === "checks_failed") && facts.pendingBlocking === 0) {
        blockers.push({ kind: "pipeline", label: "Pipeline must pass first", severity: "warning" });
      }
    } else if (named.startsWith("provider_status:")) {
      const raw = named.slice("provider_status:".length).replaceAll("_", " ");
      blockers.push({ kind: "provider_status", label: `Blocked (${raw})`, severity: "warning" });
    }
  }
  // GitHub says blocked and nothing above or below explains it: say so rather than call it ready.
  if (mss === "BLOCKED" && blockers.length === 0 && facts.pendingBlocking === 0) {
    blockers.push({ kind: "branch_protection", label: "Blocked by the branch rules", severity: "warning" });
  }

  const known = KNOWN_STATES.includes(mss);
  // UNSTABLE says something is not passing: with no non-passing check to point at, the data is stale.
  const unstableUnexplained = mss === "UNSTABLE" && facts.failed + facts.pending === 0;
  const unsettled = !known || unstableUnexplained;
  const left = leftPhrase(estimateLeftMs(input.checks ?? [], now));
  // UNSTABLE: what fails or runs is not required, so GitHub lets anyone who may merge do it now; no admin bypass is needed.
  const mergeableNow = MERGEABLE_NOW.includes(mss);
  const canMerge = viewer ? viewer.can_merge : true;
  const adminMenu: PrMenuAction[] =
    mergeableNow && canMerge && !queueRequired
      ? [{ kind: "merge", label: "Merge anyway", method: preferred, destructive: true }]
      : viewer?.can_merge_as_admin && !conflicts
        ? [{ kind: "merge_admin", label: "Merge anyway", method: preferred, destructive: true }]
        : [];

  // ---- blocked ----
  if (blockers.length > 0) {
    const single = blockers.length === 1 ? blockers[0] : null;
    const title = single ? blockerTitle(single, base) : `${blockers.length} blockers`;
    const progress = [...passedSkipped(facts), ...(facts.pendingBlocking ? [`${facts.pendingBlocking} still running`] : []), ...optionalNotes(facts)];
    const ask = mergeableNow
      ? "None of this is required by the branch rules, so it can still merge."
      : `${blockers.length === 1 ? "Resolve this" : "Resolve these"} before it can merge.`;
    const detail = `${progress.length > 0 ? `${progress.join(" · ")}. ` : ""}${ask}`;
    const severity: VerdictSeverity = blockers.some((b) => b.severity === "danger") ? "danger" : "warning";
    const menu: PrMenuAction[] = [];
    let primary: PrPrimaryAction;
    // GitLab merge-when-pipeline-succeeds can be armed while checks are the only blocker:
    // it merges once a later pipeline succeeds.
    const canArmChecks =
      gitlab &&
      !auto &&
      canMerge &&
      viewer?.can_enable_auto_merge === true &&
      blockers.every((b) => b.kind === "checks_failed" || b.kind === "external_checks" || b.kind === "pipeline");
    if (conflicts) {
      primary = { kind: "resolve_in_conversation", label: "Resolve in conversation" };
    } else if (behind && viewer?.can_update_branch !== false) {
      primary = { kind: "update_branch", label: "Update branch" };
    } else if (canArmChecks) {
      primary = { kind: "auto_merge", label: "Merge when ready", method: preferred };
    } else {
      primary = NONE(severity === "danger" ? "Can't merge yet" : "Waiting on review");
    }
    if (canArmChecks) {
      menu.push(...methods.slice(1).map((m): PrMenuAction => ({ kind: "auto_merge", label: `Merge when ready (${METHOD_LABEL[m].toLowerCase()})`, method: m })));
    }
    if (behind && primary.kind !== "update_branch" && viewer?.can_update_branch !== false) {
      menu.push({ kind: "update_branch", label: "Update branch" });
    }
    if (auto && viewer?.can_disable_auto_merge !== false) menu.push({ kind: "cancel_auto_merge", label: "Cancel auto-merge" });
    menu.push(...adminMenu, close);
    return {
      tone: conflicts ? "conflict" : "blocked",
      severity,
      title,
      detail,
      blockers,
      next: nextStep(blockers[0], viewer?.can_merge_as_admin === true),
      primary,
      menu,
      refetch: false,
    };
  }

  // ---- armed auto-merge: GitHub will do the merge ----
  if (auto) {
    const by = auto.enabled_by ? ` Turned on by ${auto.enabled_by}.` : "";
    const verb = METHOD_VERB[(METHOD_ORDER as string[]).includes(auto.merge_method) ? (auto.merge_method as MergeMethod) : "squash"];
    const when =
      facts.pendingBlocking > 0
        ? `when ${facts.pendingBlocking === 1 ? "the check passes" : `the ${facts.pendingBlocking} checks pass`}`
        : "as soon as GitHub allows it";
    return {
      tone: "waiting",
      severity: "info",
      title: "Auto-merge is on",
      detail: `It will ${verb} ${when}.${by}`,
      blockers: [],
      next: null,
      primary: viewer?.can_disable_auto_merge === false ? NONE("Auto-merge is on") : { kind: "cancel_auto_merge", label: "Cancel auto-merge" },
      menu: [...adminMenu, close],
      refetch: false,
    };
  }

  // ---- GitHub has not settled mergeability ----
  if (unsettled && facts.pendingBlocking === 0) {
    return {
      tone: "unknown",
      severity: "neutral",
      title: "Checking whether it can merge",
      detail: gitlab ? "GitLab is checking the merge request. Refresh in a moment." : "GitHub is still working this out. Refresh in a moment.",
      blockers: [],
      next: null,
      primary: NONE("Checking…"),
      menu: [close],
      refetch: true,
    };
  }

  // ---- waiting on checks ----
  if (facts.pendingBlocking > 0) {
    // Auto-merge waits only for required checks; with none required (UNSTABLE) GitHub would merge at once.
    const canArm = (viewer ? viewer.can_enable_auto_merge : true) && !mergeableNow;
    const parts = [...passedSkipped(facts), ...(left ? [left] : []), ...optionalNotes(facts)];
    // Nothing required is pending, so a queue branch can take it now; auto-merge
    // being off never gates the queue. Required checks pending still wait, with
    // auto-merge (where allowed) joining the queue once they pass.
    const canQueueNow = queueRequired && mergeableNow && canMerge;
    return {
      tone: "waiting",
      severity: "warning",
      title: `Waiting on ${plural(facts.pendingBlocking, "check")}`,
      detail: `${parts.length > 0 ? `${parts.join(" · ")}. ` : ""}Nothing else blocks the merge.`,
      blockers: [],
      next: canQueueNow
        ? `add it to the queue for ${base}; the running checks are not required`
        : canArm
          ? queueRequired
            ? `turn on auto-merge so it joins the queue when ${facts.pendingBlocking === 1 ? "the check passes" : "the checks pass"}`
            : `turn on auto-merge so it ${METHOD_NEXT[preferred]} when ${facts.pendingBlocking === 1 ? "the check passes" : "the checks pass"}`
          : queueRequired
            ? `wait for the checks to finish, then add it to the queue for ${base}`
            : mergeableNow && canMerge
              ? "wait for the checks to finish, or merge anyway from the menu"
              : null,
      primary: canQueueNow
        ? { kind: "enqueue", label: "Add to queue" }
        : canArm
          ? { kind: "auto_merge", label: "Merge when ready", method: preferred }
          : NONE("Waiting on checks"),
      menu: [
        ...(canArm ? methods.slice(1).map((m): PrMenuAction => ({ kind: "auto_merge", label: `Merge when ready (${METHOD_LABEL[m].toLowerCase()})`, method: m })) : []),
        ...adminMenu,
        close,
      ],
      refetch: false,
    };
  }

  // ---- ready ----
  const parts = facts.total > 0 && facts.passed === facts.total ? [] : [...passedSkipped(facts), ...optionalNotes(facts)];
  const summary =
    facts.total === 0
      ? (gitlab ? "No pipeline reported." : "No checks reported.")
      : facts.passed === facts.total
        ? facts.total === 1
          ? "The check passed."
          : `All ${facts.total} checks passed.`
        : `${parts.join(" · ")}.`;
  if (queueRequired) {
    // The queue merges it with its own strategy, so there is no method to pick
    // and no auto-merge to arm, however the repository sets auto-merge.
    return {
      tone: "ready",
      severity: "success",
      title: "Ready to queue",
      detail: `${summary} Nothing blocks it. ${base} merges through a queue.`,
      blockers: [],
      next: null,
      primary: canMerge ? { kind: "enqueue", label: "Add to queue" } : NONE("You can't queue here"),
      menu: [...adminMenu, close],
      refetch: false,
    };
  }
  return {
    tone: "ready",
    severity: "success",
    title: "Ready to merge",
    detail: `${summary} Nothing blocks the merge.`,
    blockers: [],
    next: null,
    primary: canMerge ? { kind: "merge", label: METHOD_LABEL[preferred], method: preferred } : NONE("You can't merge here"),
    menu: [...(canMerge ? methods.slice(1).map((m): PrMenuAction => ({ kind: "merge", label: METHOD_LABEL[m], method: m })) : []), close],
    refetch: false,
  };
}

function blockerTitle(b: PrBlocker, base: string): string {
  switch (b.kind) {
    case "conflicts":
      return `Conflicts with ${base}`;
    case "behind":
      return `Behind ${base}`;
    case "checks_failed":
      return b.label;
    case "changes_requested":
      return "Changes requested";
    case "review_required":
      return "Waiting on review";
    case "discussions":
      return "Unresolved discussions";
    case "blocked_by_mr":
      return "Blocked by another merge request";
    case "external_checks":
      return b.label;
    case "pipeline":
      return "Pipeline must pass first";
    case "provider_status":
      return b.label;
    default:
      return "Blocked by the branch rules";
  }
}

function nextStep(first: PrBlocker, canBypass: boolean): string {
  switch (first.kind) {
    case "conflicts":
      return "have an agent resolve the conflicts in a conversation";
    case "behind":
      return "update the branch to pick up the latest changes";
    case "checks_failed":
      return "fix the failing checks, or ask an agent to";
    case "changes_requested":
      return "address the requested changes, then ask for another review";
    case "review_required":
      return canBypass ? "ask a reviewer to approve, or merge anyway as an admin" : "ask a reviewer to approve";
    case "discussions":
      return "resolve the open discussions";
    case "blocked_by_mr":
      return "merge or close the blocking merge request first";
    case "external_checks":
      return "fix the failing checks, or ask an agent to";
    case "pipeline":
      return "wait for a passing pipeline, or turn on auto-merge";
    case "provider_status":
      return "open the merge request to see what it still needs";
    default:
      return canBypass ? "check the branch rules, or merge anyway as an admin" : "check the branch rules";
  }
}

// ---- list rows ----

export type ReadinessGroup = "needs_attention" | "awaiting_review" | "approved" | "draft";
export const READINESS_GROUPS: readonly { value: ReadinessGroup; label: string }[] = [
  { value: "needs_attention", label: "Needs attention" },
  { value: "awaiting_review", label: "Awaiting review" },
  { value: "approved", label: "Approved" },
  { value: "draft", label: "Drafts" },
];

export interface RowReason {
  label: string;
  tone: "danger" | "warning" | "success" | "info" | "neutral";
}

type RowInput = Pick<
  PullRequest,
  "state" | "is_draft" | "mergeable" | "merge_state_status" | "review_decision" | "checks_summary" | "auto_merge" | "merge_queue" | "base"
>;

/** The short reason on a list row; "Conflicts", "2 failing", "Changes requested", "6 running", "Needs review", "Ready". */
export function rowReason(pr: RowInput): RowReason {
  const state = pr.state.toUpperCase();
  if (state === "MERGED") return { label: "Merged", tone: "neutral" };
  if (state === "CLOSED") return { label: "Closed", tone: "neutral" };
  if (pr.is_draft) return { label: "Draft", tone: "neutral" };
  const mss = (pr.merge_state_status ?? "").toUpperCase();
  if (pr.mergeable === "CONFLICTING" || mss === "DIRTY") return { label: "Conflicts", tone: "danger" };
  const checks = pr.checks_summary;
  if (checks && checks.failed > 0) return { label: `${checks.failed} failing`, tone: "danger" };
  const decision = (pr.review_decision ?? "").toUpperCase();
  if (decision === "CHANGES_REQUESTED") return { label: "Changes requested", tone: "danger" };
  if (mss === "BEHIND") return { label: "Behind", tone: "warning" };
  if (pr.merge_queue) return { label: `In queue · #${pr.merge_queue.position}`, tone: "info" };
  if (pr.auto_merge) return { label: "Auto-merge on", tone: "info" };
  if (checks && checks.pending > 0) return { label: `${checks.pending} running`, tone: "warning" };
  if (decision === "REVIEW_REQUIRED") return { label: "Needs review", tone: "neutral" };
  const mergeable = mss === "CLEAN" || mss === "HAS_HOOKS" || mss === "UNSTABLE";
  if (decision === "APPROVED") return mergeable ? { label: "Ready", tone: "success" } : mss === "BLOCKED" ? { label: "Blocked", tone: "warning" } : { label: "Approved", tone: "success" };
  if (mss === "CLEAN" || mss === "HAS_HOOKS") return { label: "Ready", tone: "success" };
  if (mss === "BLOCKED") return { label: "Blocked", tone: "warning" };
  return { label: "Open", tone: "neutral" };
}

/**
 * Where an open pull request sits in the list. Merged and closed pull requests are not grouped
 * (null). Without a required review a clean pull request counts as approved.
 */
export function readinessGroup(pr: RowInput): ReadinessGroup | null {
  const state = pr.state.toUpperCase();
  if (state === "MERGED" || state === "CLOSED") return null;
  if (pr.is_draft) return "draft";
  const reason = rowReason(pr);
  if (reason.tone === "danger" || reason.label === "Behind") return "needs_attention";
  const decision = (pr.review_decision ?? "").toUpperCase();
  const mss = (pr.merge_state_status ?? "").toUpperCase();
  if (decision === "APPROVED" || (!decision && (mss === "CLEAN" || mss === "HAS_HOOKS"))) return "approved";
  return "awaiting_review";
}

// ---- lists ----

export type PrFilter = "open" | "merged" | "closed" | "all";
export const PR_FILTERS: readonly { value: PrFilter; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];

/** Title, head branch or number ("#12" or "12"). */
export function matchesPrQuery(pr: Pick<PullRequest, "title" | "head" | "number">, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/^#/, "");
  return !q || pr.title.toLowerCase().includes(q) || pr.head.toLowerCase().includes(q) || String(pr.number).includes(q);
}

/** A complete pull request link pasted into search: `https://github.com/owner/repo/pull/42`, with any trailing path, query or fragment. Lookalike hosts and malformed numbers do not parse, matching the desktop picker. */
export interface PrLink {
  /** `owner/repo`, lowercase. */
  slug: string;
  number: number;
}

export function parsePrLink(value: string): PrLink | null {
  const match = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*)(?:[/?#]\S*)?$/i.exec(value.trim());
  const number = match ? Number(match[2]) : 0;
  return match && Number.isSafeInteger(number) ? { slug: match[1]!.toLowerCase(), number } : null;
}

/** `github.com/owner/repo`, `git@github.com:owner/repo.git`, `https://github.com/owner/repo` → `owner/repo`. Null for anything else. */
export function repoSlugOfRemote(remote: string | null | undefined): string | null {
  const clean = (remote ?? "").trim().replace(/\.git\/?$/, "").replace(/\/$/, "");
  const match = /^(?:(?:https?:\/\/|ssh:\/\/)(?:[^/@]+@)?github\.com[/:]|git@github\.com:|github\.com\/)([^/\s]+\/[^/\s]+)$/i.exec(clean);
  return match ? match[1]!.toLowerCase() : null;
}

/**
 * Where a pasted link opens. A loaded row wins, since it names the exact project and group
 * member. Next a single project's own remote, then a group whose member identities include
 * the repository; the caller resolves that group's member path before opening. Null when no
 * known project holds the repository.
 */
export type PrLinkTarget =
  | { kind: "open"; projectId: string; repo?: string; number: number }
  | { kind: "group"; projectId: string; number: number };

export function resolvePrLink(
  link: PrLink,
  projects: readonly Project[],
  rows: readonly { project: Project; pr: Pick<PullRequest, "number" | "repo" | "url"> }[],
): PrLinkTarget | null {
  const row = rows.find(({ pr }) => pr.number === link.number && parsePrLink(pr.url)?.slug === link.slug);
  if (row) return { kind: "open", projectId: row.project.id, ...(row.pr.repo ? { repo: row.pr.repo } : {}), number: link.number };
  const single = projects.find((p) => p.kind !== "group" && repoSlugOfRemote(p.repo?.remote) === link.slug);
  if (single) return { kind: "open", projectId: single.id, number: link.number };
  const group = projects.find(
    (p) => p.kind === "group" && [p.repo, ...(p.repos ?? [])].some((identity) => repoSlugOfRemote(identity?.remote) === link.slug),
  );
  return group ? { kind: "group", projectId: group.id, number: link.number } : null;
}

/** Newest activity first across projects. */
export function byUpdated<T extends { pr: Pick<PullRequest, "updated_at"> }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => b.pr.updated_at.localeCompare(a.pr.updated_at));
}

/** "No open pull requests", "No pull requests": the empty list's title for a filter. */
export function emptyPrTitle(filter: PrFilter): string {
  return filter === "all" ? "No pull requests" : `No ${filter} pull requests`;
}

// ---- checkout and repair conversations ----

type ThreadLike = Pick<Thread, "id" | "project_id" | "status" | "worktree" | "subagent" | "delegation">;

/** Conversations in this project with their own worktree: where a checkout or repair can run. */
export function repairChoices<T extends ThreadLike>(threads: readonly T[], projectId: string): T[] {
  return threads.filter(
    (t) => t.project_id === projectId && !!t.worktree && t.status !== "archived" && !t.subagent && !t.delegation,
  );
}

/**
 * The conversation a draft repairs in: the one it chose (`"new"` asks for a new one), else a
 * worktree conversation already on the pull request's head branch.
 */
export function linkedRepairThread<T extends ThreadLike>(
  threads: readonly T[],
  projectId: string,
  head: string | undefined,
  chosen: string | null,
): T | undefined {
  const choices = repairChoices(threads, projectId);
  if (chosen === "new") return undefined;
  if (chosen) return choices.find((t) => t.id === chosen);
  return head ? choices.find((t) => t.worktree?.branch === head) : undefined;
}

/** A conversation that is working (or waiting on you) can't take a checkout or repair yet. */
export function repairBlocked(thread: Pick<Thread, "status"> | undefined): boolean {
  return thread?.status === "running" || thread?.status === "awaiting-approval";
}
