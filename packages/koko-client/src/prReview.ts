// Pull request review drafts: durable text, inline anchors and selected findings bound to the
// commit they were written against. Pure; shared by desktop, GPUIX and mobile so a draft and
// its repair prompt mean the same thing in every client. (Moved from desktop state/prReviewModel.ts.)
import type {
  PrPageKind,
  PrPageResult,
  PrInlineComment,
  PrReviewEntry,
  Problem,
} from "./types.ts"
import { errorMessage, problemOf } from "./problem.ts"
import { untrustedDataBlock } from "./untrustedPrompt.ts"

export type ReviewWorkspace = "overview" | "changes" | "conversation"
export function reviewWorkspaceKind(
  workspace: ReviewWorkspace,
  current: PrPageKind
): PrPageKind {
  if (workspace === "changes") return "files"
  if (workspace === "conversation")
    return ["comments", "reviews", "review_comments"].includes(current)
      ? current
      : "comments"
  return current
}
export function reviewOverviewCache(
  previousHead: string | null,
  currentHead: string,
  page: PrPageResult | null,
  file: string | null
) {
  return previousHead === currentHead
    ? { page, file }
    : { page: null, file: null }
}

export interface ReviewDraft {
  /** Commit whose visible diff supplied this review text and inline anchors. */
  sourceHead: string | null
  body: string
  inline: PrInlineComment[]
  pendingInline: PrInlineComment | null
  selected: string[]
  findings: Record<string, PrReviewEntry>
  threadId: string | null
}
export const emptyReviewDraft = (): ReviewDraft => ({
  sourceHead: null,
  body: "",
  inline: [],
  pendingInline: null,
  selected: [],
  findings: {},
  threadId: null,
})

export function hasReviewDraftContent(draft: ReviewDraft): boolean {
  return !!draft.body || draft.inline.length > 0 || draft.pendingInline !== null
}

export function reviewDraftIsStale(
  draft: ReviewDraft,
  currentHead: string
): boolean {
  return hasReviewDraftContent(draft) && draft.sourceHead !== currentHead
}

/** Editing an existing draft never silently moves its anchors to a newer head. */
export function bindReviewDraft(
  current: ReviewDraft,
  patch: Partial<ReviewDraft>,
  visibleHead: string | null
): ReviewDraft {
  const next = { ...current, ...patch }
  if (!hasReviewDraftContent(next)) next.sourceHead = null
  else if (!("sourceHead" in patch) && !hasReviewDraftContent(current))
    next.sourceHead = visibleHead
  return next
}

export function reuseReviewDraftText(
  draft: ReviewDraft,
  currentHead: string
): ReviewDraft {
  if (draft.inline.length || draft.pendingInline)
    throw new Error(
      "Remove old inline drafts and their unfinished editor before using text for the current commit. Choose new lines to re-anchor those comments."
    )
  return bindReviewDraft(draft, { sourceHead: currentHead }, currentHead)
}

export function clearReviewDraft(draft: ReviewDraft): ReviewDraft {
  return {
    ...draft,
    sourceHead: null,
    body: "",
    inline: [],
    pendingInline: null,
  }
}

export function assertReviewDraftHead(draft: ReviewDraft, currentHead: string) {
  if (reviewDraftIsStale(draft, currentHead))
    throw new Error(
      "This draft belongs to a different commit. Review the current changes, then reuse its text or clear it and choose new inline anchors before submitting."
    )
}

/** A successful submission removes only the exact content that was sent.
 * Typing during a slow request must remain a new draft; failure changes nothing. */
export function afterReviewSubmission(
  current: ReviewDraft,
  submitted: ReviewDraft
): ReviewDraft {
  const sent = new Set(
    submitted.inline.map((comment) => JSON.stringify(comment))
  )
  return {
    ...current,
    body: current.body === submitted.body ? "" : current.body,
    inline: current.inline.filter(
      (comment) => !sent.has(JSON.stringify(comment))
    ),
  }
}
export async function submitReviewDraft(
  submitted: ReviewDraft,
  publish: () => Promise<unknown>,
  read: () => ReviewDraft,
  save: (draft: ReviewDraft) => void,
  currentHead?: string
) {
  if (currentHead !== undefined) assertReviewDraftHead(submitted, currentHead)
  await publish()
  save(afterReviewSubmission(read(), submitted))
}

export function selectedReviewFindings(draft: ReviewDraft): PrReviewEntry[] {
  return draft.selected
    .map((id) => draft.findings[id])
    .filter((entry): entry is PrReviewEntry => !!entry)
}
export function toggleReviewFinding(
  draft: ReviewDraft,
  id: string,
  entry: PrReviewEntry
): ReviewDraft {
  if (!draft.selected.includes(id) && draft.selected.length >= 100) return draft
  const selected = draft.selected.includes(id)
    ? draft.selected.filter((value) => value !== id)
    : [...draft.selected, id]
  const findings = { ...draft.findings }
  if (selected.includes(id)) findings[id] = entry
  else delete findings[id]
  return { ...draft, selected, findings }
}

export interface RestoredReviewDraft {
  draft: ReviewDraft
  /** A draft was stored, but part of it could not be read back. Saving the
   * restored draft would overwrite the stored copy and lose that part, so
   * callers keep it read-only until the user discards it. */
  unreadable: boolean
}

/**
 * Loading a local draft treats malformed data as absent, never as executable
 * input, and reports when stored data had to be dropped or cut short. A
 * missing draft (null or undefined) is a normal first visit, not unreadable.
 */
export function restoreReviewDraft(value: unknown): RestoredReviewDraft {
  if (value === null || value === undefined)
    return { draft: emptyReviewDraft(), unreadable: false }
  if (typeof value !== "object" || Array.isArray(value))
    return { draft: emptyReviewDraft(), unreadable: true }
  const draft = value as Partial<ReviewDraft>
  let unreadable = false
  const known = ["sourceHead", "body", "inline", "pendingInline", "selected", "findings", "threadId"]
  if (Object.keys(draft).some((key) => !known.includes(key))) unreadable = true
  const validComment = (comment: unknown): comment is PrInlineComment => {
    if (!comment || typeof comment !== "object") return false
    const c = comment as PrInlineComment
    return (
      typeof c.path === "string" &&
      Number.isInteger(c.line) &&
      c.line > 0 &&
      (c.side === "LEFT" || c.side === "RIGHT") &&
      typeof c.body === "string" &&
      c.body.length <= 65536
    )
  }
  const findings: Record<string, PrReviewEntry> = {}
  const selected: string[] = []
  if (draft.selected !== undefined && !Array.isArray(draft.selected)) unreadable = true
  if (Array.isArray(draft.selected) && draft.selected.length > 100) unreadable = true
  if (
    draft.findings !== undefined &&
    (!draft.findings || typeof draft.findings !== "object" || Array.isArray(draft.findings))
  )
    unreadable = true
  for (const id of Array.isArray(draft.selected)
    ? draft.selected.slice(0, 100)
    : []) {
    const entry =
      draft.findings && typeof draft.findings === "object"
        ? draft.findings[id as string]
        : undefined
    if (
      typeof id === "string" &&
      entry &&
      typeof entry.body === "string" &&
      typeof entry.author === "string"
    ) {
      findings[id] = entry
      selected.push(id)
    } else unreadable = true
  }
  if (draft.findings && typeof draft.findings === "object" && !Array.isArray(draft.findings)) {
    const kept = new Set(selected)
    if (Object.keys(draft.findings).some((id) => !kept.has(id))) unreadable = true
  }
  if (
    draft.sourceHead !== undefined &&
    draft.sourceHead !== null &&
    !(typeof draft.sourceHead === "string" && draft.sourceHead.length <= 128)
  )
    unreadable = true
  if (draft.body !== undefined && !(typeof draft.body === "string" && draft.body.length <= 65536))
    unreadable = true
  if (draft.inline !== undefined && !Array.isArray(draft.inline)) unreadable = true
  if (Array.isArray(draft.inline) && draft.inline.length > 100) unreadable = true
  if (Array.isArray(draft.inline) && draft.inline.some((comment) => !validComment(comment)))
    unreadable = true
  if (
    draft.pendingInline !== undefined &&
    draft.pendingInline !== null &&
    !validComment(draft.pendingInline)
  )
    unreadable = true
  if (
    draft.threadId !== undefined &&
    draft.threadId !== null &&
    typeof draft.threadId !== "string"
  )
    unreadable = true
  return {
    unreadable,
    draft: {
      sourceHead:
        typeof draft.sourceHead === "string" && draft.sourceHead.length <= 128
          ? draft.sourceHead
          : null,
      body: typeof draft.body === "string" ? draft.body.slice(0, 65536) : "",
      inline: Array.isArray(draft.inline)
        ? draft.inline.filter(validComment).slice(0, 100)
        : [],
      pendingInline: validComment(draft.pendingInline)
        ? draft.pendingInline
        : null,
      selected,
      findings,
      threadId: typeof draft.threadId === "string" ? draft.threadId : null,
    },
  }
}

export function readReviewDraft(value: unknown): ReviewDraft {
  return restoreReviewDraft(value).draft
}

/**
 * The repair prompt: trusted instructions naming only the pull request
 * reference and reviewed head, then the title and every selected finding
 * framed as untrusted data. Findings are fitted to the 64 KiB limit
 * (short ones whole, long ones sharing the budget, each cut marked)
 * rather than refused; the refusal remains only if the record headings
 * alone cannot fit.
 */
export function repairReviewPrompt(
  number: number,
  title: string,
  url: string,
  head: string,
  draft: ReviewDraft
): string {
  const records = [
    { heading: "Pull request title", text: title },
    ...selectedReviewFindings(draft).map((entry) => ({
      heading: entry.path
        ? entry.line == null
          ? `${entry.path} (outdated: refers to code that has changed since; check whether it still applies)`
          : `${entry.path}:${entry.line} (${entry.side ?? "RIGHT"})`
        : `Review by ${entry.author}`,
      text: entry.body,
    })),
    ...draft.inline.map((entry) => ({
      heading: `${entry.path}:${entry.line} (${entry.side})`,
      text: entry.body,
    })),
  ]
  const headText = `Repair pull request #${number}.\n${url}\nReviewed head: ${head}\n\nAddress the selected review findings in the data block below and verify the changes.`
  const tail =
    "Keep the repair on this pull request’s branch. Report the changes and validation. Do not resolve review threads or reply to them; change the code and push, and leave resolving, publishing reviews, closing and merging to the human."
  const limit = 64 * 1024
  const budget =
    limit - new TextEncoder().encode(`${headText}\n\n\n\n${tail}`).byteLength
  const body = `${headText}\n\n${untrustedDataBlock("Selected review findings from GitHub:", records, budget)}\n\n${tail}`
  if (new TextEncoder().encode(body).byteLength > limit)
    throw new Error(
      "These findings exceed the 64 KiB repair limit. Select fewer findings or shorten your inline drafts, then send again."
    )
  return body
}

export type PrErrorClass = "gh-missing" | "gh-auth" | "gh-rate-limit" | "no-remote" | "other"
/** Sorts a daemon error into the recovery the user needs. */
export function classifyPrError(text: string): PrErrorClass {
  if (/\b(GitLab|glab|Bitbucket)\b/i.test(text)) return "other"
  if (/no git remotes|not a git repository|no such remote|no GitHub remote/i.test(text)) return "no-remote"
  // Generic HTTP and process failures do not identify the provider. The legacy
  // RPC name github.pr.list is used by every provider.
  if (!/\bgh\b|GitHub (?:CLI|hosts?)/i.test(text)) return "other"
  // `run gh` alone is what daemons before 0.21.2 said when gh wasn't on their PATH.
  if (/command not found|No such file|program not found|gh: not found|GitHub CLI \(gh\) isn['’]t installed|(^|: )run gh$/im.test(text))
    return "gh-missing"
  // Before sign-in: a rate-limit answer can mention the sign-in command or
  // arrive as a 403, and neither signing in nor checking access lifts it.
  if (/api rate limit|rate limit (?:exceeded|reached)|secondary rate limit|rate[- ]limited|HTTP 429|too many requests/i.test(text))
    return "gh-rate-limit"
  if (/gh auth login|not logged in|authentication required|HTTP 401|gh isn['’]t signed in/i.test(text))
    return "gh-auth"
  return "other"
}

/**
 * The `Problem` of a pull request or Actions call that failed: the daemon's `data.problem`, else one sorted from the
 * message for daemons that send none. Always has a `detail` with the technical text.
 */
export function ghProblem(error: unknown): Problem {
  const text = errorMessage(error)
  const sent = problemOf(error)
  if (sent) return { ...sent, detail: sent.detail ?? text }
  const retry = { id: "retry", label: "Check again" }
  switch (classifyPrError(text)) {
    case "gh-missing":
      return { kind: "tool_missing", subject: "gh", action: { id: "install_tool", label: "Install GitHub CLI", params: { tool: "gh" } }, secondary: retry, detail: text, retryable: true }
    case "gh-auth":
      return { kind: "signed_out", subject: "gh", action: { id: "sign_in", label: "Sign in to GitHub", params: { provider: "gh" } }, secondary: retry, detail: text, retryable: true }
    case "gh-rate-limit":
      return { kind: "permission", subject: "gh_rate_limit", title: "GitHub rate limit reached", hint: "Wait for the limit to reset, then check again.", action: retry, detail: text, retryable: true }
    case "no-remote":
      return { kind: "not_found", subject: "github_remote", detail: text, retryable: true }
    default:
      if (!/\bgh\b/i.test(text) || /\b(GitLab|glab|Bitbucket)\b/i.test(text)) return { kind: "internal", detail: text, retryable: true }
      if (/HTTP 403/i.test(text)) return { kind: "permission", subject: "gh", detail: text, retryable: true }
      if (/HTTP 404/i.test(text)) return { kind: "not_found", subject: "gh", detail: text, retryable: true }
      return { kind: "internal", detail: text, retryable: true }
  }
}

/** Whether `problem` is a GitHub CLI that has to be installed or signed in before anything loads. */
export const isGhSetup = (problem: Problem): boolean => problem.subject === "gh" && (problem.kind === "tool_missing" || problem.kind === "signed_out")
