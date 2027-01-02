// Actionable errors: the one place that turns any failure into the words a person reads. It prefers the daemon's
// `data.problem` (kind + subject); for older daemons and client-side failures it sorts the error itself (an offline
// machine, a connection that closed, a machine error code, the text of a gh, git or permission failure). Headlines never
// contain "RpcCallError", "invalid params", "not found:", exit codes or paths; the technical text is only `detail`.
import { classifyPrError } from "./prReview.ts"
import { errorMessage, problemOf } from "./problem.ts"
import type { JsonValue, Problem, ProblemKind, ProviderKind } from "./types.ts"

/** What the person was doing when it failed. */
export interface ProblemContext {
  /** A verb phrase for "Couldn't …": "load pull requests", "send your message", "rename the thread". */
  action: string
  /** What a setup fix unlocks, for "Install GitHub CLI to …"; defaults to `action`. */
  goal?: string
  /** The machine the call ran on, when it isn't this one: "SatyaMas". */
  machine?: string
  /**
   * Using another machine's sign-in on `machine` (binding an account to the machine that shares sign-ins). With it, a
   * refusal an older daemon words badly (a missing scope, a bare permission or offline error) still reads as a sentence
   * naming both machines, with "Sign in on <machine> instead" (`sign_in_here`) as the fix.
   */
  borrow?: BorrowContext
}

export interface BorrowContext {
  /** The machine being set up: the one to sign in on instead. */
  machineId: string
  machine: string
  /** The machine whose sign-in it tried to use. */
  lender?: string
  provider?: ProviderKind
  instance?: string
}

/** `Problem.subject` of a failure to use another machine's sign-in; its action is `sign_in_here`. */
export const LOGIN_BORROW_SUBJECT = "login_borrow"
/** `Problem.subject` of a failed or refused step of a sign-in card (`RequestProgress.problem`). */
export const LOGIN_REQUEST_SUBJECT = "login_request"
/** "Sign in on <machine> instead": stop borrowing, sign the account in on `params.machine_id` itself. */
export const SIGN_IN_HERE_ACTION = "sign_in_here"
/** `Problem.subject` of a named Antigravity sign-in that `agy` failed for a reason other than the code. */
export const ANTIGRAVITY_LOGIN_SUBJECT = "antigravity_login"
/** `Problem.subject` of a named Antigravity sign-in during which the computer's own `agy` login changed. */
export const ANTIGRAVITY_SHARED_LOGIN_SUBJECT = "antigravity_shared_login"
/** `Problem.subject` of a send naming an upload the chat's machine doesn't have; the daemon's title names the file. */
export const ATTACHMENT_SUBJECT = "attachment"
/** `Problem.subject` of a workspace file that did not answer within the read deadline; the daemon's title names the file. */
export const FILE_NOT_RESPONDING_SUBJECT = "file_not_responding"

/** `Problem.subject` of a write refused because the thread only records tool calls another machine made here. */
export const RECORD_THREAD_SUBJECT = "record_thread"
/** `Problem.subject` of a write refused because the thread only records a provider subagent's work; the daemon's hint names the parent thread to send to instead. */
export const SUBAGENT_THREAD_SUBJECT = "subagent_thread"

/** `Problem.subject`s of a refused queue move: the row or its named neighbor vanished, the queue changed under the move, or the move would cross the follow-up already sending. The client re-reads the queue for all three. */
export const QUEUE_ANCHOR_GONE_SUBJECT = "queue_anchor_gone"
export const QUEUE_ANCHOR_STALE_SUBJECT = "queue_anchor_stale"
export const QUEUE_BOUNDARY_SUBJECT = "queue_boundary"
export const QUEUE_EDITING_SUBJECT = "queue_editing"

/** `Problem.subject`s of a refused queue merge: a row vanished, the queue changed under the merge, the merge would cross the follow-up already sending, or the rows do not belong together. The client re-reads the queue for all four. */
export const QUEUE_MERGE_GONE_SUBJECT = "queue_merge_gone"
export const QUEUE_MERGE_STALE_SUBJECT = "queue_merge_stale"
export const QUEUE_MERGE_BOUNDARY_SUBJECT = "queue_merge_boundary"
export const QUEUE_MERGE_INCOMPATIBLE_SUBJECT = "queue_merge_incompatible"
export const QUEUE_MERGE_EDITING_SUBJECT = "queue_merge_editing"

/** `Problem.subject` of a steer that named its turn (`expected_turn_id`) and was refused because that turn is no longer running. Nothing was recorded; the client queues the message behind its follow-ups, keeping its sent order, instead of retrying the steer. */
export const STEER_TURN_ENDED_SUBJECT = "steer_turn_ended"

/** `Problem.subject` of an archive refused because the thread gained message or turn activity after the row archived from was drawn (`seen_last_seq`). Nothing was archived; the client refreshes its list, marks the thread unread, and the person archives again only after seeing what arrived. */
export const ARCHIVE_NEW_ACTIVITY_SUBJECT = "archive_new_activity"

/** Whether an archive was refused for activity newer than the row archived from: a validation outcome, distinct from a transport failure. Nothing was archived. */
export function isArchiveNewActivity(error: unknown): boolean {
  const problem = problemOf(error)
  return problem?.kind === "conflict" && problem.subject === ARCHIVE_NEW_ACTIVITY_SUBJECT
}

/** `Problem.subject` of a send stopped before persisting because its model is known not to accept image input. The draft survives; switching model or declaring image support in settings lets the same message send. */
export const MODEL_IMAGE_INPUT_SUBJECT = "model_image_input"

/** `Problem.subject` of a send stopped before persisting because its model is known not to accept audio input. The draft survives; switching model or declaring audio support in settings lets the same message send. */
export const MODEL_AUDIO_INPUT_SUBJECT = "model_audio_input"

/** `Problem.subject` of a turn the provider refused because the request was too large; the next ordinary message continues without the oversized attachments. */
export const REQUEST_TOO_LARGE_SUBJECT = "request_too_large"

/** `Problem.subject` of a temporary network-edge block (a 403 challenge page): the login is fine and sending a message continues, so no sign-in is offered. */
export const NETWORK_EDGE_SUBJECT = "network_edge"

/** `Problem.subject` of a message written to the provider process whose acknowledgement never arrived (a timeout, or the process exited). It may already have run, attachments included, so no one-click retry is offered; the person checks first and sends a follow-up about what is left. */
export const OUTCOME_UNKNOWN_SUBJECT = "outcome_unknown"

/** `Problem.subject`s of a send refused by its agent's update, and of an update request refused because one is already running or the agent is off. The daemon names the agent in its title and hint; the send stays retryable under the same message id. */
export const AGENT_UPDATE_FAILED_SUBJECT = "agent_update_failed"
export const AGENT_UPDATE_TIMED_OUT_SUBJECT = "agent_update_timed_out"
export const AGENT_UPDATE_RUNNING_SUBJECT = "agent_update_running"
export const AGENT_UPDATE_DISABLED_SUBJECT = "agent_update_disabled"

export interface ProblemViewAction {
  /** What the client does: `install_tool`, `sign_in`, `retry`, `open_machines`, `copy_detail`, `update`, … */
  id: string
  label: string
  params?: { [key: string]: JsonValue }
}

export interface ProblemView {
  kind: ProblemKind
  subject?: string
  /** The headline: the outcome or the fix, sentence case, no final period. */
  title: string
  /** One sentence of why or what next. */
  body: string
  action?: ProblemViewAction
  secondary?: ProblemViewAction
  /** The technical text, verbatim, for Details and Copy. */
  detail: string
  retryable: boolean
}

const TOOL_LABELS: Record<string, string> = {
  gh: "GitHub CLI",
  git: "Git",
  tailscale: "Tailscale",
  node: "Node.js",
  npm: "Node.js",
  npx: "Node.js",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  "cursor-agent": "Cursor",
  agy: "Antigravity",
  acp: "The ACP agent",
  antigravity: "Antigravity",
  grok: "Grok Build",
  muse: "Muse Code",
  pi: "Pi",
  omp: "Oh My Pi",
}

/** Why Koko needs a tool, for the tools people meet first. */
const TOOL_WHY: Record<string, string> = {
  gh: "Koko uses your own GitHub sign-in through the GitHub CLI (gh). Install it once and every project can use it.",
  git: "Koko uses Git for checkpoints, commits and worktrees.",
  tailscale: "Koko links your computers through your own Tailscale network.",
  node: "Install Node.js 20 or newer, then try again.",
}

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? tool
}

const retry = (label = "Try again"): ProblemViewAction => ({ id: "retry", label })
const copyDetail: ProblemViewAction = { id: "copy_detail", label: "Copy details" }

/** The words, fix and details for `error`, whatever it is. */
export function describeProblem(error: unknown, context: ProblemContext): ProblemView {
  const message = errorMessage(error)
  const problem = problemOf(error) ?? legacyProblem(error, message)
  const detail = problem.detail ?? message
  const view = copyFor(problem, message, context)
  return { kind: problem.kind, ...(problem.subject ? { subject: problem.subject } : {}), ...view, detail, retryable: problem.retryable ?? view.retryable }
}

type Copy = Pick<ProblemView, "title" | "body" | "action" | "secondary" | "retryable">

function copyFor(problem: Problem, message: string, context: ProblemContext): Copy {
  const where = context.machine ?? "this computer"
  const goal = context.goal ?? context.action
  const plain = plainSentence(message)
  const subject = problem.subject
  if (subject === LOGIN_BORROW_SUBJECT) return borrowCopy(problem, plain, context)
  if (context.borrow) {
    const legacy = legacyBorrowCopy(problem, message, context.borrow)
    if (legacy) return legacy
  }
  // A repository another machine added to a group, which this machine couldn't clone: the daemon words it,
  // since only it knows the repository, its host and why.
  if (subject === "group_member")
    return {
      title: problem.title ?? "Couldn't add a repository to this group",
      body: plainSentence(problem.hint ?? "") ?? "Try again. If it keeps happening, copy the details and report them.",
      // "Copy it (850 MB)" carries `copy_large`; otherwise Try again.
      action: problem.action?.id === "retry" ? { id: "retry", label: problem.action.label, ...(problem.action.params ? { params: problem.action.params as { [key: string]: JsonValue } } : {}) } : retry("Try again"),
      secondary: copyDetail,
      retryable: true,
    }
  // A sign-in card's attempt (`koko_request_login`): the daemon words it, since only it saw the CLI.
  if (subject === LOGIN_REQUEST_SUBJECT)
    return {
      title: problem.title ?? `Couldn't ${context.action}`,
      body: plainSentence(problem.hint ?? "") ?? plain ?? "Try again, or sign in from a terminal.",
      ...(problem.action?.id === "retry" ? { action: retry(problem.action.label) } : {}),
      ...(problem.detail ? { secondary: copyDetail } : {}),
      retryable: true,
    }
  // A workspace file that never answered (stalled mount, cloud file still downloading): the daemon names it.
  if (subject === FILE_NOT_RESPONDING_SUBJECT)
    return {
      title: problem.title ?? "That file isn't responding",
      body: plainSentence(problem.hint ?? "") ?? "It may be on a stalled mount or still downloading. Try again in a moment.",
      action: retry(),
      secondary: copyDetail,
      retryable: true,
    }
  // Written to the provider process, never acknowledged: it may already have
  // run, so there is no Try again here. Checking comes first.
  if (subject === OUTCOME_UNKNOWN_SUBJECT)
    return {
      title: problem.title ?? "That message may have already run",
      body: "Koko sent it but never heard back, so it may already have run, attachments included. Check the thread and your files before sending anything again. Send a follow-up about what is left.",
      secondary: copyDetail,
      retryable: false,
    }
  if (subject === ANTIGRAVITY_LOGIN_SUBJECT)
    return {
      title: problem.title ?? "Antigravity couldn't finish signing in",
      body: plainSentence(problem.hint ?? "") ?? "Open the sign-in page again and paste the new code. Each code works only with the newest link.",
      secondary: copyDetail,
      retryable: true,
    }
  // `agy` may have stored the new sign-in over the computer's own: the account isn't added, and the person checks theirs.
  if (subject === ANTIGRAVITY_SHARED_LOGIN_SUBJECT)
    return {
      title: problem.title ?? `Antigravity may have replaced ${where}'s own sign-in`,
      body: plainSentence(problem.hint ?? "") ?? `Koko didn't add the account. Run agy in a terminal on ${where} and sign your own account back in if it changed.`,
      secondary: copyDetail,
      retryable: false,
    }
  if (
    subject === AGENT_UPDATE_FAILED_SUBJECT ||
    subject === AGENT_UPDATE_TIMED_OUT_SUBJECT ||
    subject === AGENT_UPDATE_RUNNING_SUBJECT ||
    subject === AGENT_UPDATE_DISABLED_SUBJECT
  )
    return {
      title: problem.title ?? `Couldn't ${context.action}`,
      body: plainSentence(problem.hint ?? "") ?? plain ?? "Try again.",
      action: retry(),
      secondary: copyDetail,
      retryable: true,
    }
  switch (problem.kind) {
    case "tool_missing": {
      if (!subject) {
        const body = plainSentence(problem.hint ?? "") ?? plain ?? `A program Koko needs isn't installed on ${where}. Install it, then try again.`
        return { title: problem.title ?? `Couldn't ${context.action}`, body, secondary: retry("Check again"), retryable: true }
      }
      const label = toolLabel(subject)
      const why = TOOL_WHY[subject] ?? `${label} isn't installed on ${where}, or Koko can't find it.`
      return {
        title: `Install ${label} to ${goal}`,
        body: context.machine ? `${label} isn't installed on ${context.machine}. ${why}` : why,
        action: { id: "install_tool", label: `Install ${label}`, params: { tool: subject } },
        secondary: retry("Check again"),
        retryable: true,
      }
    }
    case "signed_out":
      if (subject === "gh")
        return {
          title: `Sign in to GitHub to ${goal}`,
          body: "The GitHub CLI (gh) is installed but isn’t signed in. Koko uses your own GitHub sign-in through it.",
          action: { id: "sign_in", label: "Sign in to GitHub", params: { provider: "gh" } },
          secondary: retry("Check again"),
          retryable: true,
        }
      return {
        title: subject ? `${toolLabel(subject)} is signed out` : `Sign in to ${goal}`,
        body: plain ?? "Sign in, then try again.",
        action: { id: "sign_in", label: "Sign in", params: subject ? { provider: subject } : {} },
        secondary: retry(),
        retryable: true,
      }
    case "permission":
      // A GitHub rate limit: the daemon words it, since only it read the
      // reset or retry time. Waiting is the fix, never signing in.
      if (subject === "gh_rate_limit")
        return {
          title: problem.title ?? "GitHub rate limit reached",
          body: plainSentence(problem.hint ?? "") ?? "Wait for the limit to reset, then check again.",
          action: retry("Check again"),
          retryable: true,
        }
      if (subject === "gh")
        return { title: "GitHub refused access", body: "The signed-in GitHub account can’t see or change this repository. Check its access on GitHub, then try again.", secondary: retry(), retryable: true }
      return { title: `Koko isn't allowed to ${context.action}`, body: plain ?? `${capitalize(where)} refused access. Check the permissions, then try again.`, action: retry(), secondary: copyDetail, retryable: true }
    case "offline": {
      // A temporary network-edge block: the daemon words it, and the fix is
      // sending again once it clears, never signing in or machine settings.
      if (subject === NETWORK_EDGE_SUBJECT)
        return {
          title: problem.title ?? "Temporarily blocked by the network",
          body: plainSentence(problem.hint ?? "") ?? "This is a temporary network block, not a login problem. Send a message to continue.",
          action: retry(),
          secondary: copyDetail,
          retryable: true,
        }
      const machine = subject ?? context.machine
      return {
        title: machine ? `${machine} is offline` : `Can't reach Koko to ${context.action}`,
        body: machine ? "Koko keeps trying. Make sure that computer is awake and online." : "Check the connection. Koko keeps trying.",
        action: retry(),
        secondary: { id: "open_machines", label: "Machine settings" },
        retryable: true,
      }
    }
    case "conflict":
      // A refused queue move: the daemon names the boundary it hit; the client has already re-read the queue.
      if (subject === QUEUE_ANCHOR_GONE_SUBJECT || subject === QUEUE_ANCHOR_STALE_SUBJECT || subject === QUEUE_BOUNDARY_SUBJECT || subject === QUEUE_EDITING_SUBJECT)
        return { title: problem.title ?? "Couldn't move that follow-up", body: plainSentence(problem.hint ?? "") ?? "The queue is current now. Move from there.", retryable: true }
      // A refused queue merge: the daemon names the boundary it hit; the client has already re-read the queue.
      if (subject === QUEUE_MERGE_GONE_SUBJECT || subject === QUEUE_MERGE_STALE_SUBJECT || subject === QUEUE_MERGE_BOUNDARY_SUBJECT || subject === QUEUE_MERGE_INCOMPATIBLE_SUBJECT || subject === QUEUE_MERGE_EDITING_SUBJECT)
        return { title: problem.title ?? "Couldn't merge those follow-ups", body: plainSentence(problem.hint ?? "") ?? "The queue is current now. Merge from there.", retryable: true }
      // A stale archive: the thread has activity the row never showed and
      // was not archived; the client has already refreshed its list.
      if (subject === ARCHIVE_NEW_ACTIVITY_SUBJECT)
        return { title: problem.title ?? "This thread has new activity", body: plainSentence(problem.hint ?? "") ?? "It was not archived. Open it to see what arrived.", retryable: false }
      // A named steer whose turn ended: the client queues it in line, so this copy only
      // shows when that requeue could not land either.
      if (subject === STEER_TURN_ENDED_SUBJECT)
        return { title: problem.title ?? "That turn already ended", body: plainSentence(problem.hint ?? "") ?? "Your message was not steered into it. Queue it to keep it in line.", retryable: false }
      // `/clear` while the thread works: the daemon's words name what to stop.
      if (subject === "turn_running" || subject === "background_work")
        return { title: problem.title ?? "Stop the current turn first", body: plainSentence(problem.hint ?? "") ?? "Then try again.", retryable: false }
      if (subject === "busy")
        return { title: `Couldn't ${context.action}`, body: "Koko is busy with other work. Try again in a moment.", action: retry(), retryable: true }
      return { title: `Couldn't ${context.action}`, body: plain ?? "Something changed at the same time. Refresh, then try again.", action: retry(), retryable: true }
    case "invalid_input":
      // A record thread has no agent: the daemon's hint names it and points at the thread that called.
      if (subject === RECORD_THREAD_SUBJECT)
        return { title: problem.title ?? "This thread only records calls from another machine", body: plainSentence(problem.hint ?? "") ?? "It has no agent to message or change. Open the thread that called to send or change anything.", secondary: copyDetail, retryable: false }
      // A picker value the agent definitively refused: the daemon's title
      // and hint already name the fix, and the picker stops offering it.
      if (subject === "effort" || subject === "mode" || subject === "model" || subject === "antigravity")
        return { title: problem.title ?? "That value isn't available", body: plainSentence(problem.hint ?? "") ?? plain ?? "Pick a value this agent supports.", secondary: copyDetail, retryable: false }
      // A subagent thread only records the subagent's work: the daemon's hint names the parent thread to send to instead.
      if (subject === SUBAGENT_THREAD_SUBJECT)
        return { title: problem.title ?? "This thread is read-only", body: plainSentence(problem.hint ?? "") ?? "It only records a provider subagent's work and cannot receive messages. Send to its parent thread instead.", secondary: copyDetail, retryable: false }
      return { title: `Couldn't ${context.action}`, body: plain ?? "Koko didn't accept that. Check what you entered, then try again.", secondary: copyDetail, retryable: false }
    case "not_found":
      // "clipboard.png didn't upload to fedora": the draft's machine changed after the upload, or the upload failed.
      if (subject === ATTACHMENT_SUBJECT) return { title: `${problem.title ?? "An attachment didn't upload"}${context.machine ? ` to ${context.machine}` : ""}`, body: plainSentence(problem.hint ?? "") ?? "Attach it again.", secondary: copyDetail, retryable: false }
      if (subject === "github_remote") return { title: "This project isn’t on GitHub", body: "Add a GitHub remote to this repository, then try again.", secondary: retry(), retryable: true }
      if (subject === "gh") {
        // The daemon names the account a 404 was answered for in its hint and offers the sign-in
        // recovery with it; without that hint (an older daemon, or no account it could read) the
        // copy stays generic.
        const signIn = problem.action?.id === "sign_in" ? { id: "sign_in", label: problem.action.label, params: { provider: "gh" } } : undefined
        return {
          title: "GitHub couldn’t find this",
          body: plainSentence(problem.hint ?? "") ?? "Check that origin points at GitHub and that the signed-in account can see the repository, then try again.",
          ...(signIn ? { action: signIn } : {}),
          secondary: signIn ? retry("Check again") : retry(),
          retryable: true,
        }
      }
      return { title: `Couldn't ${context.action}`, body: notFoundBody(subject, plain), action: retry("Refresh"), retryable: false }
    case "update_needed":
      return { title: `Update Koko to ${goal}`, body: plain ?? `This needs a newer Koko on ${where}.`, action: { id: "update", label: "Update" }, retryable: false }
    case "internal":
    default:
      return {
        title: `Couldn't ${context.action}`,
        body: plain ?? "Try again. If it keeps happening, copy the details and report them.",
        action: retry(),
        secondary: copyDetail,
        retryable: true,
      }
  }
}

const signInHere = (borrow: Pick<BorrowContext, "machineId" | "machine" | "provider" | "instance">): ProblemViewAction => ({
  id: SIGN_IN_HERE_ACTION,
  label: `Sign in on ${borrow.machine} instead`,
  params: { machine_id: borrow.machineId, ...(borrow.provider ? { provider: borrow.provider } : {}), ...(borrow.instance ? { instance: borrow.instance } : {}) },
})

/** A daemon's `login_borrow` problem: its sentence, and "Sign in on <machine> instead" as the fix. */
function borrowCopy(problem: Problem, plain: string | null, context: ProblemContext): Copy {
  const daemonAction = problem.action?.id === SIGN_IN_HERE_ACTION ? problem.action : undefined
  const params = (daemonAction?.params ?? {}) as { [key: string]: JsonValue }
  const action: ProblemViewAction | undefined = daemonAction
    ? { id: SIGN_IN_HERE_ACTION, label: daemonAction.label, params: { ...params, ...(context.borrow && !params.machine_id ? { machine_id: context.borrow.machineId } : {}) } }
    : context.borrow
      ? signInHere(context.borrow)
      : undefined
  const secondary = problem.secondary?.id === "retry" ? retry(problem.secondary.label) : copyDetail
  return {
    title: problem.title ?? `Couldn't ${context.action}`,
    body: plainSentence(problem.hint ?? "") ?? plain ?? "Sign in on this machine instead, or try again.",
    ...(action ? { action } : {}),
    secondary,
    retryable: true,
  }
}

/** An older daemon's refusal while using another machine's sign-in, in words that name both machines. */
function legacyBorrowCopy(problem: Problem, message: string, borrow: BorrowContext): Copy | null {
  const lender = borrow.lender ?? "That machine"
  const title = borrow.lender ? `Couldn't use ${borrow.lender}'s sign-in` : "Couldn't use the shared sign-in"
  const detail = problem.detail ?? message
  const action = signInHere(borrow)
  if (/missing scope: (access|accounts):write/i.test(detail))
    return { title, body: `${borrow.machine} needs a newer Koko to use another machine's sign-ins. Update Koko on ${borrow.machine} and try again, or sign in on ${borrow.machine} instead.`, action, secondary: copyDetail, retryable: true }
  if (problem.kind === "permission")
    return { title, body: `${lender} doesn't let other machines use its sign-ins. Choose Share this machine’s sign-ins for ${borrow.lender ?? "it"} in Settings → Accounts, or sign in on ${borrow.machine} instead.`, action, secondary: copyDetail, retryable: true }
  if (problem.kind === "offline")
    return { title, body: `${lender} is offline. Bring it online and try again, or sign in on ${borrow.machine} instead.`, action, secondary: retry(), retryable: true }
  if (problem.kind === "update_needed")
    return { title, body: `${lender} needs a newer Koko to share its sign-ins. Update it, or sign in on ${borrow.machine} instead.`, action, secondary: copyDetail, retryable: false }
  return null
}

function notFoundBody(subject: string | undefined, plain: string | null): string {
  if (subject === "terminal") return "This terminal has closed. Open a new one."
  if (subject === "thread") return "This thread was deleted or moved. Refresh, then try again."
  if (subject === "project") return "This project was removed or moved. Refresh, then try again."
  return plain ?? "It may have been deleted or moved. Refresh, then try again."
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * `text` when it already reads as one or two plain sentences a person can act on, else `null`. Wire jargon, class
 * names, exit codes, OS error numbers, stack frames and file paths are technical: they belong in Details.
 */
export function plainSentence(text: string): string | null {
  const t = text.trim()
  if (!t || t.length > 240 || t.includes("\n") || !/\s/.test(t)) return null
  if (/RpcCallError|invalid params|^not found:|method not found|missing scope|os error \d|exit (code|status)|errno|EPERM|EACCES|ENOENT|panicked|\bat .+:\d+:\d+|^\w*Error:|^run \S+:|^\S+ \S+.*failed:|program not found|\(code -?\d+\)|^[a-z_]+\.[a-z_.]+:/i.test(t)) return null
  if (/[A-Za-z]:\\|\\\\\?\\|(^|[\s"'(])\/(Users|home|usr|tmp|var|opt|private|etc)\//.test(t)) return null
  return /[.!?]$/.test(t) ? t : `${t}.`
}

/** The problem an error from an older daemon, or from the client itself, most likely is. */
function legacyProblem(error: unknown, message: string): Problem {
  const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined
  if (name === "OfflineError" || name === "ConnectionClosedError" || name === "OutcomeUnknownError") {
    // An `OfflineError` from the machine set says whose it is: "SatyaMas is offline. Try again when it reconnects."
    const machine = name === "OfflineError" ? /^(.+?) is offline\b/i.exec(message)?.[1] : undefined;
    return { kind: "offline", ...(machine && machine.length <= 64 && machine !== "This machine" ? { subject: machine } : {}), detail: message, retryable: true };
  }
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined
  if (typeof code === "string") {
    const machine = machineProblem(code, message)
    if (machine) return machine
  }
  const text = textProblem(message)
  if (text) return text
  if (typeof code === "number") return { kind: kindForCode(code), detail: message, retryable: true }
  return { kind: "internal", detail: message, retryable: true }
}

/** A `MachineError` code from the machine set (`machines.ts`). */
function machineProblem(code: string, detail: string): Problem | null {
  switch (code) {
    case "unreachable":
    case "no_route":
    case "refresh_failed":
      return { kind: "offline", detail, retryable: true }
    case "identity_mismatch":
    case "unpinned":
    case "insecure_route":
      return { kind: "permission", subject: "machine", detail, retryable: false }
    case "identity_unproven":
      return { kind: "permission", subject: "machine", detail, retryable: true }
    case "version_mismatch":
      return { kind: "update_needed", subject: "machine", detail, retryable: false }
    case "channel_refused":
      return { kind: "permission", subject: "machine", detail, retryable: false }
    case "unpaired":
      return { kind: "signed_out", subject: "machine", detail, retryable: true }
    case "clock":
      return { kind: "internal", subject: "clock", detail, retryable: true }
    default:
      return null
  }
}

/** Sorts the text older daemons sent, most specific first. */
function textProblem(text: string): Problem | null {
  const detail = text
  const prClass = classifyPrError(text)
  if (/(^|\b)gh\b|GitHub CLI/.test(text) && prClass === "gh-missing") return { kind: "tool_missing", subject: "gh", detail, retryable: true }
  if (prClass === "gh-auth") return { kind: "signed_out", subject: "gh", detail, retryable: true }
  if (prClass === "gh-rate-limit")
    return { kind: "permission", subject: "gh_rate_limit", title: "GitHub rate limit reached", hint: "Wait for the limit to reset, then check again.", detail, retryable: true }
  const spawn = /(?:^|: )run ([\w.-]+)(?:: (?:program not found|No such file or directory)|$)/im.exec(text) ?? /([\w.-]+): (?:program not found|command not found)/i.exec(text)
  if (spawn) return { kind: "tool_missing", subject: shortTool(spawn[1]), detail, retryable: true }
  if (/isn['’]t installed or isn['’]t on PATH/i.test(text)) {
    const tool = /^(\S+) isn['’]t installed/i.exec(text)?.[1]
    return { kind: "tool_missing", ...(tool && !tool.includes(" ") ? { subject: shortTool(tool) } : {}), detail, retryable: true }
  }
  const named = /\b(Tailscale|Git|Node\.js|GitHub CLI) (?:is not|isn['’]t) installed/i.exec(text)
  if (named) {
    const tool = { tailscale: "tailscale", git: "git", "node.js": "node", "github cli": "gh" }[named[1].toLowerCase()]
    return { kind: "tool_missing", ...(tool ? { subject: tool } : {}), detail, retryable: true }
  }
  if (/comes with Node\.js|Install Node\.js/i.test(text)) return { kind: "tool_missing", subject: "node", detail, retryable: true }
  if (/EPERM|EACCES|operation not permitted|permission denied|Access is denied|os error 5\b/i.test(text)) return { kind: "permission", detail, retryable: true }
  if (/\bis offline\b|\bis paused\b|Network request failed|Connection (timed out|closed|refused)/i.test(text)) {
    const machine = /^(.+?) is (?:offline|paused)\b/i.exec(text)?.[1]
    return { kind: "offline", ...(machine && machine.length <= 64 ? { subject: machine } : {}), detail, retryable: true }
  }
  const notFound = /^not found: (\w+)/i.exec(text)
  if (notFound) return { kind: "not_found", subject: notFound[1], detail, retryable: false }
  if (/^too many (concurrent requests|calls in flight)/i.test(text)) return { kind: "conflict", subject: "busy", detail, retryable: true }
  if (/^invalid params:/i.test(text)) return { kind: "invalid_input", detail, retryable: false }
  if (/^method not found:/i.test(text)) return { kind: "update_needed", detail, retryable: false }
  return null
}

function shortTool(program: string): string {
  return program.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "")
}

/** The kind an error with only a JSON-RPC code most likely is (the daemon's `ProblemKind::for_code`). */
function kindForCode(code: number): ProblemKind {
  switch (code) {
    case -32700:
    case -32600:
    case -32602:
      return "invalid_input"
    case -32601:
      return "update_needed"
    case -32001:
    case -32002:
    case -32015:
      return "permission"
    case -32003:
      return "not_found"
    case -32004:
    case -32012:
    case -32014:
      return "conflict"
    default:
      return "internal"
  }
}

/** What a failed turn knows about itself: the harness's own text and, when the daemon could tell, what it means. */
export interface TurnFailure {
  error: string
  problem?: Problem | null
}

export interface TurnFailureContext {
  /** The agent that ran the turn, named in the headline. */
  provider: ProviderKind
  /** Which of its accounts ran it, so Sign in signs that account in again. */
  instance?: string
  /** The machine the agent ran on, when it isn't this one: "SatyaMas". */
  machine?: string
  /** A phone: it can't run a fix, so the words say what to do on `machine` and no buttons are offered. */
  phone?: boolean
}

const PROVIDER_TOOLS: Record<ProviderKind, string> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  pi: "pi",
  omp: "omp",
  cursor: "cursor",
  antigravity: "antigravity",
  "grok-build": "grok",
  muse: "muse",
  acp: "acp",
}

/** The short tool name the daemon uses as a problem's `subject` for this agent (`claude`, `codex`, ...). */
export const providerTool = (provider: ProviderKind): string => PROVIDER_TOOLS[provider] ?? provider

/**
 * The words and buttons for a failed turn, or `null` when Koko could not tell what failed (the harness's own text is then
 * all there is). A signed-out agent says so and offers Sign in; a usage limit and a lost connection name the agent. Everything
 * else is `describeProblem`'s copy for "send your message". The body only tells the person what to do next: Koko does not
 * send the message again by itself.
 */
export function describeTurnFailure(failure: TurnFailure, context: TurnFailureContext): ProblemView | null {
  const view = turnFailureView(failure, context)
  if (!view || !context.phone) return view
  // A phone runs no fix: the words name the computer and there are no buttons.
  const { action: _action, secondary: _secondary, ...words } = view
  return words
}

function turnFailureView(failure: TurnFailure, context: TurnFailureContext): ProblemView | null {
  const problem = failure.problem
  if (!problem) return null
  const tool = providerTool(context.provider)
  const label = toolLabel(tool)
  const detail = problem.detail ?? failure.error
  const view = (copy: Omit<ProblemView, "kind" | "subject" | "detail" | "retryable"> & { retryable?: boolean }): ProblemView => ({
    kind: problem.kind,
    ...(problem.subject ? { subject: problem.subject } : {}),
    detail,
    retryable: problem.retryable ?? true,
    ...copy,
  })
  const where = context.machine ? ` on ${context.machine}` : ""
  const there = context.machine ?? "your computer"
  const phone = context.phone === true
  const account = { provider: tool, ...(context.instance ? { instance: context.instance } : {}) }
  // Written to the provider process, never acknowledged: it may already have
  // run, attachments included. No one-click retry could tell, so none is
  // offered; a definite rejection keeps its own fix below.
  if (problem.subject === OUTCOME_UNKNOWN_SUBJECT) {
    const memory = detail.includes("stopped by SIGKILL")
      ? "The system stopped it, often because the computer ran low on memory. Close other apps if you can. "
      : ""
    return view({
      title: `${label} may have already run this message`,
      body: `${memory}Koko sent it but never heard back, so it may already have run, attachments included. Check the thread and your files before sending anything again. Send a follow-up about what is left.`,
      secondary: copyDetail,
      retryable: false,
    })
  }
  // An ACP agent is one of many behind one harness: the daemon words its problems with the agent's own name.
  if (tool === "acp" && problem.title) {
    const fix = problem.action ? { id: problem.action.id, label: problem.action.label, ...(problem.action.params ? { params: problem.action.params as { [key: string]: JsonValue } } : {}) } : retry()
    return view({ title: problem.title, body: plainSentence(problem.hint ?? "") ?? "Send your message again.", action: phone ? undefined : fix, secondary: copyDetail })
  }
  if (problem.kind === "signed_out" && problem.subject === tool) {
    return view({
      title: `${label} is signed out${where}`,
      body: phone ? `Sign in on ${there}, then send your message again.` : "Sign in, then send your message again.",
      action: { id: "sign_in", label: "Sign in", params: account },
      secondary: { id: "use_another_account", label: "Use another account", params: { provider: tool } },
    })
  }
  if (problem.kind === "permission" && problem.subject === "rate_limit") {
    const reset = problem.hint ? /^Your limit resets [^.]+\./.exec(problem.hint)?.[0] : undefined
    const actionHint = phone
      ? `Wait for the limit to reset, or switch accounts on ${there}, then send your message again.`
      : "Wait for the limit to reset, or use another account or model, then send your message again."
    return view({
      title: `${label} reached its usage limit`,
      body: reset ? `${reset} ${actionHint}` : actionHint,
      action: { id: "use_another_account", label: "Use another account", params: { provider: tool } },
    })
  }
  if (problem.kind === "invalid_input" && problem.subject === REQUEST_TOO_LARGE_SUBJECT) {
    return view({
      title: "The request was too large",
      body: "Send a follow-up and Koko will continue this thread without resending the oversized attachments.",
      secondary: copyDetail,
      retryable: false,
    })
  }
  if (problem.kind === "offline" && problem.subject === NETWORK_EDGE_SUBJECT) {
    return view({
      title: `${label} was temporarily blocked by the network${where}`,
      body: "This is a temporary network block, not a login problem: your login is fine. Send a message to continue.",
      action: retry(),
    })
  }
  if (problem.kind === "offline" && problem.subject === "network") {
    return view({
      title: `Couldn't reach ${label}${where}`,
      body: phone ? `Check the connection on ${there}, then send your message again.` : "Check the connection, then send your message again.",
      action: retry(),
    })
  }
  if (problem.kind === "update_needed" && problem.subject === tool) {
    // A daemon that named the missing piece (a command this build lacks) keeps
    // its words: they say what to do after updating, which the generic line cannot.
    return view({
      title: problem.title ?? `Update ${label}`,
      body: plainSentence(problem.hint ?? "") ?? `The installed ${label} is older than Koko needs. Update it${phone ? ` on ${there}` : ""}, then send your message again.`,
      action: { id: "update_agent", label: `Update ${label}`, params: { provider: tool } },
      secondary: retry("Check again"),
    })
  }
  if (problem.kind === "not_found" && problem.subject === tool) {
    return view({
      title: `${label} couldn't use this model`,
      body: "Choose another model, then send your message again.",
      action: { id: "choose_model", label: "Choose another model", params: { provider: tool } },
      retryable: false,
    })
  }
  const generic = describeProblem({ message: failure.error, data: { problem } }, { action: "send your message", ...(context.machine ? { machine: context.machine } : {}) })
  // A harness's own failure text is technical: the headline says what happened, the text stays in Details.
  return generic.kind === "internal" ? { ...generic, title: `${label} stopped before it could answer`, body: "Send your message again. If it keeps happening, copy the details and report them." } : generic
}
