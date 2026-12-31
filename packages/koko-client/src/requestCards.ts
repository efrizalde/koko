// The daemon's summoned request cards (sign-in, password prompt, macOS permission, a question with a deadline), as both
// clients read them: the card's input, its copy, the countdown and the one line a settled card leaves in the transcript.
// Contract: the doc comments on `LOGIN_REQUEST_TOOL`, `PROMPT_REQUEST_TOOL`, `PERMISSION_REQUEST_TOOL`, `QuestionDeadline` and
// `RequestProgress` in `types.ts`. A secret never passes through here; records show the command, never a value.
import { isSecretElicitationField } from "./elicitationSecrets.ts"
import { DAEMON_RESTARTED, questionsFor } from "./userInput.ts"
import { approvalEndKind } from "./approvalOutcome.ts"
import { describeProblem, LOGIN_REQUEST_SUBJECT, type ProblemView } from "./problems.ts"
import {
  CURSOR_QUESTION_TOOL,
  LOGIN_REQUEST_TOOL,
  PERMISSION_REQUEST_TOOL,
  PROMPT_REQUEST_TOOL,
  type ApprovalDecision,
  type ApprovalRequest,
  type LoginRequestInput,
  type PermissionRequestInput,
  type PromptRequestInput,
  type QuestionDeadline,
  type RequestAnswerer,
  type RequestProgress,
} from "./types.ts"

type Approvalish = Pick<ApprovalRequest, "tool_name" | "input">

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const text = (value: unknown): string => (typeof value === "string" ? value : "")
const maybe = (value: unknown): string | null => (typeof value === "string" && value ? value : null)

/** Why the daemon closes a card nobody answered (as for secrets). */
export const TURN_ENDED = "turn ended"
export const TIMED_OUT = "timed out"

// ---- inputs ----

export function loginRequestInput(approval: Approvalish): LoginRequestInput | null {
  if (approval.tool_name !== LOGIN_REQUEST_TOOL) return null
  const input = record(approval.input)
  const cli = text(input?.cli)
  if (!input || !cli) return null
  const methods = Array.isArray(input.methods) ? input.methods.filter((m): m is string => m === "browser" || m === "terminal") : []
  return {
    cli,
    service: text(input.service) || cli,
    reason: text(input.reason),
    account: text(input.account),
    access: maybe(input.access),
    signs_in: text(input.signs_in),
    command: text(input.command),
    methods: methods.length ? methods : ["browser", "terminal"],
    custom: input.custom === true,
    verify: maybe(input.verify),
    machine_id: maybe(input.machine_id),
    machine_name: maybe(input.machine_name),
  }
}

export function promptRequestInput(approval: Approvalish): PromptRequestInput | null {
  if (approval.tool_name !== PROMPT_REQUEST_TOOL) return null
  const input = record(approval.input)
  if (!input) return null
  const attempt = typeof input.attempt === "number" && input.attempt >= 1 ? Math.floor(input.attempt) : 1
  return {
    purpose: text(input.purpose) || "other",
    prompt: text(input.prompt),
    secret: input.secret !== false,
    confirm: input.confirm === true,
    command: maybe(input.command),
    harness: text(input.harness) || "The agent",
    host: maybe(input.host),
    key_type: maybe(input.key_type),
    fingerprint: maybe(input.fingerprint),
    embedded_in: maybe(input.embedded_in),
    unencrypted: input.unencrypted === true,
    submits: input.submits === true,
    attempt,
    wait_seconds: typeof input.wait_seconds === "number" && input.wait_seconds > 0 ? input.wait_seconds : 300,
  }
}

export function permissionRequestInput(approval: Approvalish): PermissionRequestInput | null {
  if (approval.tool_name !== PERMISSION_REQUEST_TOOL) return null
  const input = record(approval.input)
  const pane = text(input?.pane)
  if (!input || !pane) return null
  const step = typeof input.step === "number" && input.step >= 1 ? Math.floor(input.step) : null
  const steps = typeof input.steps === "number" && input.steps >= 1 ? Math.floor(input.steps) : null
  const icon = maybe(input.app_icon)
  return {
    pane,
    app: text(input.app) || "This app",
    bundle_id: maybe(input.bundle_id),
    app_path: maybe(input.app_path),
    list_name: maybe(input.list_name),
    // Only a small PNG data URI the daemon read from the bundle; anything else is the generic tile.
    app_icon: icon && icon.length <= 131072 && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(icon) ? icon : null,
    step: step !== null && steps !== null && step <= steps ? step : null,
    steps: step !== null && steps !== null && step <= steps ? steps : null,
    reason: text(input.reason),
    pane_label: text(input.pane_label) || `Privacy & Security › ${permissionPane(pane).name}`,
    url: text(input.url),
    needs_app_added: input.needs_app_added === true,
    relaunch: input.relaunch === true,
    detects: input.detects !== false,
  }
}

/** The deadline of a daemon-owned question (`koko_ask_user`); null for a harness's own `AskUserQuestion` and every approval. */
export function questionDeadline(approval: Approvalish): QuestionDeadline | null {
  if (approval.tool_name !== "AskUserQuestion") return null
  const deadline = record(record(approval.input)?.deadline)
  const endsAt = text(deadline?.ends_at)
  if (!deadline || !endsAt || Number.isNaN(Date.parse(endsAt))) return null
  const defaults = record(deadline.defaults) ?? {}
  return {
    defaults: Object.fromEntries(Object.entries(defaults).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    seconds: typeof deadline.seconds === "number" && deadline.seconds > 0 ? deadline.seconds : Math.max(1, (Date.parse(endsAt) - Date.parse(text(deadline.started_at) || endsAt)) / 1000),
    started_at: text(deadline.started_at) || endsAt,
    ends_at: endsAt,
  }
}

/** Cards whose own form replaces the composer input (the password prompt, and the sign-in card while it asks for a pasted code). */
export const isPromptRequest = (approval: Approvalish) => approval.tool_name === PROMPT_REQUEST_TOOL

// ---- copy ----

export interface PermissionPane {
  /** What the app may do, after "Let X …": "use the camera". */
  verb: string
  /** The pane's name in System Settings. */
  name: string
}

const PANES: Record<string, PermissionPane> = {
  camera: { verb: "use the camera", name: "Camera" },
  microphone: { verb: "use the microphone", name: "Microphone" },
  screen_recording: { verb: "record the screen", name: "Screen Recording" },
  accessibility: { verb: "control your Mac", name: "Accessibility" },
  local_network: { verb: "find devices on your network", name: "Local Network" },
  full_disk_access: { verb: "read all your files", name: "Full Disk Access" },
  notifications: { verb: "send notifications", name: "Notifications" },
  location: { verb: "use your location", name: "Location Services" },
}

export function permissionPane(pane: string): PermissionPane {
  return PANES[pane] ?? { verb: `use ${pane.replace(/_/g, " ")}`, name: pane.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) }
}

/** The name to show: the one the System Settings list uses, when the daemon could read it. */
export const permissionAppName = (input: Pick<PermissionRequestInput, "app" | "list_name">) => input.list_name || input.app

export const permissionTitle = (input: Pick<PermissionRequestInput, "app" | "list_name" | "pane">) => `Let ${permissionAppName(input)} ${permissionPane(input.pane).verb}`
export const permissionGrantedTitle = (input: Pick<PermissionRequestInput, "app" | "list_name" | "pane">) => `${permissionAppName(input)} can ${permissionPane(input.pane).verb}`
export const permissionStillOffTitle = (input: Pick<PermissionRequestInput, "app" | "list_name" | "pane">) => `${permissionPane(input.pane).name} is still off for ${permissionAppName(input)}`

/** What to click in System Settings, and what happens after. */
export function permissionStillOffMeta(input: Pick<PermissionRequestInput, "app" | "list_name" | "pane_label" | "needs_app_added" | "relaunch">): string {
  const name = permissionAppName(input)
  const where = input.needs_app_added
    ? `In ${input.pane_label}, add ${name} with + or by dragging it into the list, then turn on the switch next to it.`
    : `In ${input.pane_label}, turn on the switch next to ${name}.`
  const stale = ` ${permissionRecoveryLine(input)}`
  return input.relaunch ? `${where}${stale} macOS applies it after ${name} restarts.` : `${where}${stale}`
}

/** The exact row to switch on, while the card waits. */
export const permissionWaitingLine = (input: Pick<PermissionRequestInput, "app" | "list_name" | "pane" | "needs_app_added">) =>
  input.needs_app_added
    ? `Waiting for ${permissionAppName(input)} to be added in ${permissionPane(input.pane).name} and switched on…`
    : `Waiting for the switch next to ${permissionAppName(input)} in ${permissionPane(input.pane).name}…`

/** When the switch is on but the grant never registers: the stale entry recovery. */
export const permissionRecoveryLine = (input: Pick<PermissionRequestInput, "app" | "list_name">) =>
  `Switch already on? Select ${permissionAppName(input)} in the list, click the minus button to remove it, then add it again.`

export type PasswordPurpose = "sudo" | "ssh_passphrase" | "ssh_host_key" | "git_username" | "git_password" | "web_password" | "web_code" | "other"

export function passwordPurpose(input: Pick<PromptRequestInput, "purpose" | "confirm">): PasswordPurpose {
  if (input.confirm) return "ssh_host_key"
  return (["sudo", "ssh_passphrase", "ssh_host_key", "git_username", "git_password", "web_password", "web_code"] as const).find((p) => p === input.purpose) ?? "other"
}

export interface PasswordCopy {
  glyph: "lock" | "key" | "shield"
  title: string
  /** The field's label above it (git), or null for a field with a placeholder only. */
  label: string | null
  placeholder: string
  /** The word the records and the error use: "password", "passphrase", "username", "answer". */
  noun: string
  hint: string
  /** The button that sends the answer. */
  send: string
}

/** Whether a page asks, through browser use, and not a command. */
export const isWebPassword = (input: Pick<PromptRequestInput, "purpose" | "confirm">) => passwordPurpose(input).startsWith("web_")

export function passwordCopy(input: Pick<PromptRequestInput, "purpose" | "confirm" | "host"> & Partial<Pick<PromptRequestInput, "submits">>): PasswordCopy {
  const host = input.host
  const fails = "Cancel makes the command fail."
  const github = "For GitHub, Koko offers the sign-in card instead."
  const send = "Send"
  switch (passwordPurpose(input)) {
    case "sudo": return { glyph: "lock", title: "Enter your Mac password for sudo", label: null, placeholder: "Password", noun: "password", hint: fails, send }
    case "ssh_passphrase": return { glyph: "key", title: "Enter the passphrase for your SSH key", label: null, placeholder: "Passphrase", noun: "passphrase", hint: fails, send }
    case "ssh_host_key": return { glyph: "shield", title: "Trust this server?", label: null, placeholder: "", noun: "host key", hint: "", send }
    case "git_username": return { glyph: "lock", title: host ? `Sign in to ${host}` : "Sign in to the git server", label: "Username", placeholder: "Username", noun: "username", hint: github, send }
    case "git_password": return { glyph: "lock", title: host ? `Sign in to ${host}` : "Sign in to the git server", label: "Password or access token", placeholder: "Password or token", noun: "password", hint: github, send }
    case "web_password": return { glyph: "lock", title: `Your password for ${host ?? "this page"}`, label: null, placeholder: "Password", noun: "password", hint: "", send: input.submits ? "Sign in" : "Fill in" }
    case "web_code": return { glyph: "key", title: `Your code for ${host ?? "this page"}`, label: null, placeholder: "One-time code", noun: "code", hint: "", send: input.submits ? "Continue" : "Fill in" }
    case "other": return { glyph: "lock", title: "Answer the command's prompt", label: null, placeholder: "Answer", noun: "answer", hint: fails, send }
  }
}

/** "Claude Code asked in “Install the Postgres service”. Koko never answers this on its own, even in Full access." */
export function passwordMeta(input: Pick<PromptRequestInput, "purpose" | "confirm" | "host" | "harness">, threadTitle: string | null, displayName?: string): string {
  if (passwordPurpose(input) === "ssh_host_key") {
    const host = input.host ?? "this server"
    return `This Mac has never connected to ${host}. Compare the fingerprint with the one your host shows before you trust it.`
  }
  const asker = displayName?.trim() || input.harness
  const asked = threadTitle ? `${asker} asked in “${threadTitle}”.` : `${asker} asked.`
  if (isWebPassword(input)) return `${asked} Koko types it into the page for you.`
  return `${asked} Koko never answers this on its own, even in Full access.`
}

/** What to look at before typing a password for a page, or null when nothing stands out. */
export function passwordWarning(input: PromptRequestInput): string | null {
  if (!isWebPassword(input)) return null
  const noun = passwordCopy(input).noun
  const parts = [
    input.embedded_in ? `The field is part of ${input.embedded_in}, but your ${noun} goes to ${input.host}.` : "",
    input.unencrypted ? `The connection to ${input.host} isn't encrypted. Others on your network could read your ${noun}.` : "",
  ]
  return parts.filter(Boolean).join(" ") || null
}

/** The line that quotes the prompt: a command's own words, or the page's name for its field when that says more than the title. */
export function promptCaption(input: Pick<PromptRequestInput, "purpose" | "confirm" | "prompt">): { label: string; quote: string } | null {
  const quote = input.prompt.trim()
  if (!isWebPassword(input)) return quote ? { label: "The prompt says", quote } : null
  return !quote || /^(your |enter )?(password|passcode|code|one.?time code)[*: ]*$/i.test(quote) ? null : { label: "The page calls it", quote }
}

export function lockLine(agent: string, input?: Pick<PromptRequestInput, "purpose" | "confirm">): string {
  // The fallback for an agent without a name opens a sentence elsewhere.
  const who = agent === "The agent" ? "the agent" : agent
  if (input && isWebPassword(input)) return `Used once for this page. Koko never saves or logs it, and keeps it out of what ${who} sees.`
  return `Used once for this command, then dropped. Koko never stores or logs it, and ${who} never sees it.`
}

/** sudo's default `passwd_tries`. */
const SUDO_TRIES = 3

/** The error under the field when the same command asked again: the previous answer was wrong. */
export function wrongAnswerError(input: Pick<PromptRequestInput, "purpose" | "confirm" | "attempt">): string | null {
  if (input.attempt < 2) return null
  if (isWebPassword(input)) return "The page asks for it again. Check it and try once more."
  if (passwordPurpose(input) !== "sudo") return "That didn't work. Try again."
  const left = SUDO_TRIES + 1 - input.attempt
  if (left <= 0) return "That password didn't work. Check it and try again."
  return `That password didn't work. sudo allows ${left} more ${left === 1 ? "try" : "tries"}.`
}

/**
 * Where a sign-in card signs a CLI in, as the person reads it. `here` is the client's own phrase for its own computer ("this
 * Mac", "this computer"); `remote` is the name of the agent's machine when it isn't the one the person is at (null when it is,
 * or when the client can't tell).
 */
export interface LoginWhere {
  here: string
  remote: string | null
}

/** "Sign in to Cloudflare on fedora" on another machine's thread; "Sign in to Cloudflare to continue" on this one. */
export const loginTitle = (input: Pick<LoginRequestInput, "service">, remote?: string | null) =>
  remote ? `Sign in to ${input.service} on ${remote}` : `Sign in to ${input.service} to continue`

/** The Signs in line, naming the machine that gets signed in. Older daemons' own line ("… for this Mac, …") is reworded. */
export function loginSignsIn(input: Pick<LoginRequestInput, "cli" | "signs_in" | "custom" | "verify">, where: LoginWhere): string {
  const machine = where.remote ?? where.here
  if (input.custom) {
    if (input.verify) return `\`${input.cli}\` on ${machine}. Koko checks with \`${input.verify}\``
    return input.signs_in.replace(/ for this Mac/, ` on ${machine}`)
  }
  return `\`${input.cli}\` on ${machine}, so your terminal${where.remote ? " there" : ""} uses it too`
}

/** Why the card asks for the address the page ended on: the page returns to the agent's machine, which the browser can't reach. */
export function loginCallbackWhy(callback: { port: number }, where: LoginWhere & { remote: string }, busy = false): string {
  return busy
    ? `Port ${callback.port} is in use on ${where.here}, so the page can't hand the sign-in back to ${where.remote}.`
    : `The page ends at localhost:${callback.port} on ${where.remote}, which ${where.here} can't reach.`
}

/**
 * What went wrong on a sign-in card, worded for the card: the daemon's `problem` (or, from an older daemon, its `error`
 * sentence) as a headline, one sentence, Try again and the CLI's own words behind Show details. Null when nothing failed.
 */
export function loginFailure(progress: Pick<RequestProgress, "problem" | "error"> | null | undefined, service: string): ProblemView | null {
  if (!progress?.problem && !progress?.error) return null
  const problem = progress.problem ?? {
    kind: "internal" as const,
    subject: LOGIN_REQUEST_SUBJECT,
    title: "The sign-in didn't finish",
    hint: progress.error ?? "",
    action: { id: "retry", label: "Try again" },
    retryable: true,
  }
  const error = Object.assign(new Error(problem.hint ?? ""), { data: { problem: { ...problem, subject: LOGIN_REQUEST_SUBJECT } } })
  const view = describeProblem(error, { action: `sign in to ${service}` })
  // The hint is the body; only the CLI's own words go behind Show details.
  return { ...view, detail: problem.detail ?? "" }
}

/** The field's placeholder: the start of the address the page ends on. */
export const loginCallbackPlaceholder = (callback: { port: number }) => `http://localhost:${callback.port}/…`
export const loginDoneTitle = (service: string, account?: string | null) => (account ? `Signed in to ${service} as ${account}` : `Signed in to ${service}`)

/** The status line while Koko waits for the sign-in to finish. */
export function loginWaitingLine(progress: Pick<RequestProgress, "phase" | "method">): string {
  if (progress.phase === "verifying") return "Checking the sign-in…"
  return progress.method === "terminal" ? "Waiting for you to sign in in the terminal…" : "Waiting for you to finish in the browser…"
}

/** The host and path of a device page, as the caption shows it (`github.com/login/device`). */
export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`
  } catch {
    return url
  }
}

// ---- countdown ----

/** `m:ss` under an hour, `h:mm:ss` above. Rounds up, so the label reads 0:00 only when time is up. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, "0")
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`
}

export interface DeadlineState {
  phase: "running" | "paused" | "held"
  /** Time left, in ms (0 once it has passed). */
  remainingMs: number
  /** Share of the wait that is left, 1 → 0 (the ring). */
  fraction: number
}

/** Where a question's countdown stands: the daemon's progress wins; before the first progress the input's own deadline runs. */
export function deadlineState(deadline: QuestionDeadline, progress: Pick<RequestProgress, "phase" | "ends_at" | "remaining_ms"> | null | undefined, now: number): DeadlineState {
  const total = Math.max(1, deadline.seconds * 1000)
  if (progress?.phase === "held") return { phase: "held", remainingMs: 0, fraction: 0 }
  if (progress?.phase === "paused" && typeof progress.remaining_ms === "number") {
    const remainingMs = Math.max(0, progress.remaining_ms)
    return { phase: "paused", remainingMs, fraction: Math.min(1, remainingMs / total) }
  }
  const ends = Date.parse(progress?.ends_at || deadline.ends_at)
  const remainingMs = Math.max(0, (Number.isNaN(ends) ? 0 : ends) - now)
  return { phase: "running", remainingMs, fraction: Math.min(1, remainingMs / total) }
}

/** The option a question falls back to, by its index, or -1. */
export function defaultOption(deadline: QuestionDeadline | null, question: { title: string; options: { label: string }[] }): number {
  const label = deadline?.defaults[question.title]
  return label === undefined ? -1 : question.options.findIndex((option) => option.label === label)
}

/** The follow-up "Reply in chat" sends for a question a restart cut off. */
export function replyInChatMessage(question: string, answer: string): string {
  return `For “${question.replace(/\s+/g, " ").trim()}”: ${answer}`
}

/** A question a daemon restart cut off: the harness forgot it, so an answer can only go as a message. */
export function expiredQuestion(approval: Pick<ApprovalRequest, "tool_name" | "input" | "questions">, decision: ApprovalDecision | null): boolean {
  return decision?.decision === "deny" && decision.reason === DAEMON_RESTARTED && questionsFor(approval).length > 0
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap(strings) : typeof value === "string" ? [value] : [])

// Claude keeps an option's note alongside attachment paths and exact-label metadata.
function claudeAnswer(value: unknown, annotation: unknown): string[] {
  const note = text(record(annotation)?.notes).split("\n")
    .filter((line) => !line.startsWith("Attached ") && !line.startsWith("Selected options, exactly:")).join("\n").trim()
  return [...strings(value), ...(note ? [note] : [])]
}

/** Match each submitted reply to its original prompt. Only OpenCode answers by position. */
export function submittedAnswers(approval: ApprovalRequest, decision: ApprovalDecision): { question: string; answer: string }[] {
  if (decision.decision !== "submit") return []
  const response = record(decision.response)
  const tool = approval.tool_name
  if (tool === "mcp_elicitation" || tool === "acp_elicitation") {
    const input = record(approval.input)
    const schema = record(input?.requestedSchema ?? input?.requested_schema)
    const properties = record(schema?.properties) ?? {}
    const content = record(response?.content)
    // A folded companion field carries its choice field's custom text; it
    // reads as that field's answer, never as a question of its own, and a
    // secret choice's companion stays hidden with it.
    const companionOf = (key: string) =>
      ["_custom_text", "_other_text", "_custom", "_other"].find((suffix) => key.endsWith(suffix) && key.slice(0, -suffix.length) in properties)
    return Object.entries(properties).flatMap(([key, spec]) => {
      if (companionOf(key)) return []
      if (isSecretElicitationField(key, spec)) return []
      const companion = ["_custom", "_other", "_custom_text", "_other_text"].map((suffix) => `${key}${suffix}`).find((name) => name in properties)
      const custom = companion ? text(content?.[companion]) : ""
      const value = content?.[key]
      const values = (Array.isArray(value) ? value : [value]).filter((item) => ["string", "boolean", "number"].includes(typeof item))
      const shown = values.map(String).filter((item) => !["__other__", "other", "__custom__", "custom"].includes(item.toLowerCase()))
      if (custom && !shown.includes(custom)) shown.push(custom)
      if (!shown.length) return []
      return [{ question: text(record(spec)?.title) || key, answer: shown.join(", ") }]
    })
  }
  if (tool.startsWith("ui_")) {
    const answer = typeof response?.confirmed === "boolean" ? (response.confirmed ? "Confirm" : "Do not confirm") : text(response?.value)
    return answer && approval.summary ? [{ question: approval.summary, answer }] : []
  }
  const answers = response?.answers
  const keyed = record(answers)
  const list = Array.isArray(answers) ? answers : []
  return questionsFor(approval).flatMap((q, index) => {
    if (q.secret || !q.title) return []
    let values: string[]
    if (tool === "AskUserQuestion") {
      const key = approval.questions?.length && keyed && Object.hasOwn(keyed, q.id) ? q.id : q.title
      values = claudeAnswer(keyed?.[key], record(response?.annotations)?.[key])
    } else if (tool === CURSOR_QUESTION_TOOL) {
      const reply = list.find((item) => record(item)?.questionId === q.id)
      const options = approval.questions?.[index]?.options
      values = strings(record(reply)?.selectedOptionIds).map((id) => options?.find((o) => (o.value ?? o.label) === id)?.label ?? id)
    } else if (tool === "opencode_question") {
      values = strings(list[index])
    } else {
      values = strings(record(keyed?.[q.id])?.answers)
    }
    const answer = values.filter((line) => !/^Attached (file|image|window capture): /.test(line)).join("\n")
    return answer ? [{ question: q.title, answer }] : []
  })
}

/** The labels or text a submitted question answer chose, for its record. Attachment lines are left out. */
export function chosenAnswers(approval: Pick<ApprovalRequest, "tool_name" | "questions">, decision: ApprovalDecision | null): string[] {
  if (decision?.decision !== "submit") return []
  const response = record(decision.response)
  const answers = response?.answers
  let out: string[]
  if (approval.tool_name === CURSOR_QUESTION_TOOL) {
    const options = (approval.questions ?? []).flatMap((q) => q.options)
    out = (Array.isArray(answers) ? answers : []).flatMap((a) => strings(record(a)?.selectedOptionIds).map((id) => options.find((o) => (o.value ?? o.label) === id)?.label ?? id))
  } else if (approval.tool_name === "request_user_input") {
    out = Object.values(record(answers) ?? {}).flatMap((a) => strings(record(a)?.answers))
  } else if (approval.tool_name.startsWith("ui_")) {
    out = strings(response?.value)
  } else if (Array.isArray(answers)) {
    out = strings(answers)
  } else {
    out = Object.entries(record(answers) ?? {}).flatMap(([title, value]) => claudeAnswer(value, record(response?.annotations)?.[title]))
  }
  return out.filter((answer) => !answer.startsWith("Attached "))
}

/** The follow-up "Change answer" queues. */
export function changeAnswerMessage(question: string, chose: string, rather: string): string {
  return `I'd rather have “${rather}” for “${question}” instead of “${chose}”.`
}

// ---- records ----

export type RecordPart = { text: string; strong?: boolean; code?: boolean }
export type RecordGlyph = "lock" | "key" | "shield" | "cross" | "clock" | "service" | "app" | "check" | "question"
export type RecordTone = "done" | "declined" | "pending" | "ended"

export interface RequestRecord {
  glyph: RecordGlyph
  parts: RecordPart[]
  /** Quiet trailing text after a " · ". */
  detail?: string
  tone: RecordTone
}

/** The `auto` mark on a question the daemon answered itself when its deadline ran out. */
export interface AutoAnswer {
  at: string
  waitedSeconds: number
  answers: Record<string, string>
}

export function autoAnswer(decision: ApprovalDecision | null): AutoAnswer | null {
  if (decision?.decision !== "submit") return null
  const response = record(decision.response)
  const auto = record(response?.auto)
  if (!response || !auto) return null
  const answers = Object.fromEntries(Object.entries(record(response.answers) ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)]))
  return { at: text(auto.at), waitedSeconds: typeof auto.waited_seconds === "number" ? auto.waited_seconds : 0, answers }
}

/** "02:00" in the reader's locale (24 h or 12 h). */
export function clockTime(iso: string, locale?: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date)
}

/** "10 min", "45 s", "1 h 30 min". */
export function waitText(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

const endedReason = (decision: ApprovalDecision | null) => (decision?.decision === "deny" ? decision.reason ?? null : null)

function loginRecord(input: LoginRequestInput, decision: ApprovalDecision | null, live: boolean): RequestRecord {
  const service: RecordPart = { text: input.service, strong: true }
  if (decision?.decision === "submit") {
    const response = record(decision.response)
    const account = maybe(response?.account)
    const already = response?.status === "already_signed_in"
    const parts: RecordPart[] = [{ text: already ? "Already signed in to " : "Signed in to " }, service, ...(account ? [{ text: " as " }, { text: account, strong: true }] : [])]
    return { glyph: "service", parts, detail: already ? undefined : [input.cli, input.access].filter(Boolean).join(", "), tone: "done" }
  }
  const reason = endedReason(decision)
  if (decision?.decision === "deny" && reason === TIMED_OUT) return { glyph: "clock", parts: [{ text: "The sign-in to " }, service, { text: " timed out." }], tone: "ended" }
  if ((decision?.decision === "deny" && approvalEndKind(decision)) || (!decision && !live)) return { glyph: "cross", parts: [{ text: "The sign-in to " }, service, { text: reason === TURN_ENDED ? " ended with the turn." : " ended before you answered." }], tone: "ended" }
  if (decision?.decision === "deny") return { glyph: "cross", parts: [{ text: "You declined to sign in to " }, service], tone: "declined" }
  return { glyph: "service", parts: [{ text: "Waiting for you to sign in to " }, service], tone: "pending" }
}

function promptRecord(input: PromptRequestInput, decision: ApprovalDecision | null, live: boolean): RequestRecord {
  const copy = passwordCopy(input)
  const command: RecordPart[] = input.command ? [{ text: input.command, strong: true }] : [{ text: "the command" }]
  const failed: RecordPart[] = input.command ? [{ text: " " }, { text: input.command, strong: true }, { text: " failed." }] : [{ text: " The command failed." }]
  const purpose = passwordPurpose(input)
  if (purpose === "ssh_host_key") {
    const host: RecordPart = { text: input.host ?? "the server", strong: true }
    if (decision?.decision === "submit" && record(decision.response)?.confirmed === true)
      return { glyph: "shield", parts: [{ text: "Trusted " }, host, ...(input.key_type ? [{ text: ` (${input.key_type})` }] : []), { text: " and added it to " }, { text: "~/.ssh/known_hosts", code: true }], tone: "done" }
    if (decision?.decision === "submit" || (decision?.decision === "deny" && !endedReason(decision)) || endedReason(decision) === "declined")
      return { glyph: "cross", parts: [{ text: "Didn't connect to " }, host, { text: "." }, ...failed], tone: "declined" }
  }
  if (isWebPassword(input)) return webPromptRecord(input, decision, live)
  if (decision?.decision === "submit") {
    if (purpose === "other") return { glyph: "lock", parts: [{ text: "Answered the prompt from " }, ...command], detail: "used once", tone: "done" }
    return { glyph: "lock", parts: [{ text: `Sent your ${copy.noun} to ` }, ...command], detail: "used once", tone: "done" }
  }
  const reason = endedReason(decision)
  const prompt = purpose === "ssh_passphrase" ? "passphrase prompt" : purpose === "ssh_host_key" ? "host key question" : purpose === "other" ? "prompt" : "password prompt"
  if (decision?.decision === "deny" && reason === TIMED_OUT)
    return { glyph: "clock", parts: [{ text: `Nobody answered the ${prompt} in ${waitText(input.wait_seconds)}.` }, ...failed], tone: "ended" }
  if ((decision?.decision === "deny" && approvalEndKind(decision)) || (!decision && !live))
    return { glyph: "cross", parts: [{ text: reason === TURN_ENDED ? `The ${prompt} closed when the turn ended.` : `The ${prompt} closed before you answered.` }], tone: "ended" }
  if (decision?.decision === "deny") return { glyph: "cross", parts: [{ text: `You cancelled the ${prompt}.` }, ...failed], tone: "declined" }
  return { glyph: copy.glyph === "shield" ? "shield" : "lock", parts: [{ text: `Waiting for your ${copy.noun} for ` }, ...command], tone: "pending" }
}

function webPromptRecord(input: PromptRequestInput, decision: ApprovalDecision | null, live: boolean): RequestRecord {
  const { noun } = passwordCopy(input)
  const host: RecordPart = { text: input.host ?? "the page", strong: true }
  const reason = endedReason(decision)
  if (decision?.decision === "submit") return { glyph: "lock", parts: [{ text: `Filled in your ${noun} for ` }, host], detail: "used once", tone: "done" }
  if (decision?.decision === "deny" && reason === TIMED_OUT)
    return { glyph: "clock", parts: [{ text: `Nobody typed the ${noun} for ` }, host, { text: ` in ${waitText(input.wait_seconds)}.` }], tone: "ended" }
  if ((decision?.decision === "deny" && approvalEndKind(decision)) || (!decision && !live))
    return { glyph: "cross", parts: [{ text: `The question for your ${noun} closed ${reason === TURN_ENDED ? "when the turn ended" : "before you answered"}.` }], tone: "ended" }
  if (decision?.decision === "deny") return { glyph: "cross", parts: [{ text: `You didn't give a ${noun} for ` }, host, { text: "." }], tone: "declined" }
  return { glyph: "lock", parts: [{ text: `Waiting for your ${noun} for ` }, host], tone: "pending" }
}

function permissionRecord(input: PermissionRequestInput, decision: ApprovalDecision | null, live: boolean): RequestRecord {
  const app: RecordPart = { text: permissionAppName(input), strong: true }
  const pane = permissionPane(input.pane)
  if (decision?.decision === "submit") {
    const status = record(decision.response)?.status
    if (status === "stopped") return { glyph: "cross", parts: [{ text: "Stopped waiting for " }, app, { text: ` to get ${pane.name}` }], tone: "ended" }
    return { glyph: "app", parts: [app, { text: ` can ${pane.verb}` }], detail: status === "user_confirmed" ? "you turned it on in System Settings" : "turned on in System Settings", tone: "done" }
  }
  if ((decision?.decision === "deny" && approvalEndKind(decision)) || (!decision && !live))
    return { glyph: "cross", parts: [{ text: "The request for " }, app, { text: ` to ${pane.verb} ended.` }], tone: "ended" }
  if (decision?.decision === "deny") return { glyph: "cross", parts: [{ text: "Declined to let " }, app, { text: ` ${pane.verb}` }], tone: "declined" }
  return { glyph: "app", parts: [{ text: "Waiting for " }, app, { text: ` to get ${pane.name}` }], tone: "pending" }
}

function autoRecord(auto: AutoAnswer, locale?: string): RequestRecord {
  const chosen = Object.values(auto.answers)
  const parts: RecordPart[] = [{ text: "Chose " }]
  chosen.forEach((answer, i) => {
    if (i > 0) parts.push({ text: i === chosen.length - 1 ? " and " : ", " })
    parts.push({ text: `“${answer}”`, strong: true })
  })
  const at = clockTime(auto.at, locale)
  parts.push({ text: at ? ` automatically at ${at}` : " automatically" })
  return { glyph: "clock", parts, detail: auto.waitedSeconds > 0 ? `no answer within ${waitText(auto.waitedSeconds)}` : undefined, tone: "done" }
}

function answeredByRecord(approval: ApprovalRequest, decision: ApprovalDecision, by: RequestAnswerer): RequestRecord {
  const chosen = chosenAnswers(approval, decision)
  return { glyph: "check", parts: [{ text: "Answered by " }, { text: by.title || "an agent", strong: true }], detail: chosen.length ? chosen.map((answer) => `“${answer}”`).join(", ") : undefined, tone: "done" }
}

/** A question a restart cut off. Questions with options get a "Reply in chat" button; a free-text one is answered in the composer. */
const expiredRecord = (approval: ApprovalRequest): RequestRecord => ({
  glyph: "clock",
  parts: [{ text: "This question expired when Koko restarted." }],
  detail: questionsFor(approval).some((q) => q.options.length && !q.secret) ? undefined : "answer it in the chat instead",
  tone: "ended",
})

/** The line a summoned card leaves in the transcript, or null for any other approval. `live` is false once the turn is over.
 *  `answeredBy` names the delegating agent that answered a question for the user. */
export function requestRecord(approval: ApprovalRequest, decision: ApprovalDecision | null, live = true, locale?: string, answeredBy?: RequestAnswerer | null): RequestRecord | null {
  if (answeredBy && decision?.decision === "submit") return answeredByRecord(approval, decision, answeredBy)
  if (expiredQuestion(approval, decision)) return expiredRecord(approval)
  const login = loginRequestInput(approval)
  if (login) return loginRecord(login, decision, live)
  const prompt = promptRequestInput(approval)
  if (prompt) return promptRecord(prompt, decision, live)
  const permission = permissionRequestInput(approval)
  if (permission) return permissionRecord(permission, decision, live)
  const auto = approval.tool_name === "AskUserQuestion" ? autoAnswer(decision) : null
  if (auto) return autoRecord(auto, locale)
  return null
}

export const recordText = (record: RequestRecord) => `${record.parts.map((part) => part.text).join("")}${record.detail ? ` · ${record.detail}` : ""}`

// ---- settings ----

/** `settings.ask_deadlines` when the daemon has none yet. */
export const ASK_DEADLINE_DEFAULTS = { enabled: true, max_seconds: 900 } as const

/** "Longest wait an agent can set": the choices, in seconds; a value set elsewhere is listed too. */
export function askDeadlineOptions(current?: number): { value: string; label: string }[] {
  const choices = [300, 600, 900, 1800, 3600, 14400]
  const label = (s: number) => (s < 3600 ? `${s / 60} minutes` : s === 3600 ? "1 hour" : `${s / 3600} hours`)
  const list = current && !choices.includes(current) ? [...choices, current].sort((a, b) => a - b) : choices
  return list.map((s) => ({ value: String(s), label: choices.includes(s) ? label(s) : waitText(s) }))
}
