// "Report a problem": the text of a prefilled GitHub issue for a failure, with everything personal taken out first. The repository is
// public, so nothing that names the person, their computer, their folders or their accounts may reach the issue. The app shows this text
// in a review sheet, lets the person edit it, and opens the issue only when they confirm.
//
// `redactForReport` is the one place that decides what is removed; `buildProblemReport` assembles the issue from a `ProblemView`;
// `reportIssueUrl` makes the address (kept short enough for GitHub to accept).
import type { ProblemView } from "./problems.ts"
import { graphemePrefix } from "./text.ts"
import type { UnrecognizedEventEntry } from "./types.ts"

export const REPORT_REPO_URL = "https://github.com/efrizalde/koko"

/** What is known about this computer and this build; each value is redacted like the rest. */
export interface ReportEnvironment {
  /** The desktop or mobile app's version. */
  app?: string
  /** The daemon's version, when connected to one. */
  daemon?: string
  /** "Windows", "macOS", "Linux", "Android" or "iOS", with a version if known. */
  os?: string
  /** The machine's CPU architecture: "x64", "arm64". */
  arch?: string
}

export interface ReportNames {
  /** The signed-in user name of the OS account. */
  users?: readonly string[]
  /** Host names of this computer and the names people gave other machines. */
  machines?: readonly string[]
  /** Home folders, replaced whole wherever they appear (a non-standard home is not caught by the path shapes). */
  homes?: readonly string[]
}

export interface ProblemReport {
  title: string
  body: string
}

const REDACTED = {
  path: "<path>",
  email: "<email>",
  secret: "<secret>",
  user: "<user>",
  machine: "<machine>",
  address: "<address>",
  link: "<pairing link>",
} as const

/** Caps what a long technical text adds to the issue: the start has the cause, the end the last frames. */
const DETAIL_LIMIT = 1800
/** GitHub refuses an address much beyond this. */
const URL_LIMIT = 7000

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Names to find in free text: not empty and long enough that replacing them cannot mangle ordinary words. */
function nameList(names: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  for (const raw of names ?? []) {
    const name = raw.trim()
    if (name.length >= 3 && !/^(root|user|admin|name|home|test|this|local)$/i.test(name)) seen.add(name)
  }
  // Longest first, so "satyamas-pc" goes before "satyamas".
  return [...seen].sort((a, b) => b.length - a.length)
}

function replaceNames(text: string, names: string[], replacement: string): string {
  let out = text
  for (const name of names) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegex(name)}(?![A-Za-z0-9])`, "gi"), replacement)
  return out
}

/** Keys whose value is a credential in `key=value`, `key: value` and `"key": "value"` forms. */
const SECRET_KEY = String.raw`(?:[\w.-]*?(?:token|secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|auth(?:orization)?|credential|cookie|session|private[_-]?key|signature|bearer)[\w.-]*)`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Quoted credential values, masked to their closing quote. A log line that carries JSON as text escapes its quotes
 * (`{\"password\": \"correct horse\"}`), and a quoted flag value can hold spaces too, so the word-sized rules below
 * would leave everything after the first space readable. A quote inside the value is escaped one level deeper than
 * the closing quote (`\\\"` inside `\"…\"`, `\"` inside `"…"`), so the closing quote is the one with the same number
 * of backslashes before it as the opening quote. An unterminated value is masked to the end of its line.
 */
function maskQuotedSecrets(input: string): string {
  const start = new RegExp(
    String.raw`(?:(\\?["'])(?:set-cookie|cookie|authorization)[ \t]*:[ \t]*)|(?:(?:\\?["'])?${SECRET_KEY}(?:\\?["'])?[ \t]*[:=][ \t]*(\\?["']))|(?:--${SECRET_KEY}(?:[ \t]+|\\?["'][ \t]*,[ \t]*)(\\?["']))`,
    "gi",
  )
  let out = ""
  let cursor = 0
  for (let match = start.exec(input); match; match = start.exec(input)) {
    const delimiter = match[1] ?? match[2] ?? match[3]
    const valueStart = match.index + match[0].length
    const quote = delimiter.at(-1) ?? '"'
    const slashes = delimiter.length - 1
    let end = valueStart
    while (end < input.length && input[end] !== "\n") {
      if (input[end] === quote) {
        let run = 0
        while (input[end - run - 1] === "\\") run++
        if (run === slashes) break
      }
      end++
    }
    const closed = end < input.length && input[end] === quote
    out += input.slice(cursor, valueStart) + REDACTED.secret
    if (closed) {
      out += delimiter
      cursor = end + 1
    } else {
      cursor = end
    }
    start.lastIndex = cursor
  }
  return out + input.slice(cursor)
}

/** Credentials and secret-looking strings. */
function stripSecrets(input: string): string {
  let text = maskQuotedSecrets(input)
  // Pairing links carry the one-time code and the address.
  text = text.replace(/(?:koko|koko):\/\/pair\?[^\s"'<>)]*/gi, REDACTED.link)
  // `user:password@host` in any URL.
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, `$1${REDACTED.secret}@`)
  // Known token shapes.
  text = text
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, REDACTED.secret)
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, REDACTED.secret)
    .replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED.secret)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED.secret)
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED.secret)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, REDACTED.secret)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED.secret)
  // "Authorization: Bearer abc", "Bearer abc".
  // Whole header values: a cookie header carries several credentials at once, and only the first looks like a key.
  text = text.replace(/\b(Cookie|Set-Cookie|Authorization)(\s*:\s*)[^\r\n]+/gi, (whole, name: string, separator: string, offset: number, full: string) => {
    // A header inside a quoted log line was already masked to its closing quote above; keep the text after it.
    const quoted = /(\\?["'])$/.exec(full.slice(0, offset))
    if (!quoted) return `${name}${separator}${REDACTED.secret}`
    const rest = whole.slice(name.length + separator.length)
    const close = rest.indexOf(quoted[1])
    return close >= 0 ? `${name}${separator}${REDACTED.secret}${rest.slice(close)}` : `${name}${separator}${REDACTED.secret}`
  })
  text = text.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED.secret}`)
  // key=value, key: value, "key": "value" for credential-like keys.
  text = text.replace(
    new RegExp(String.raw`(["']?${SECRET_KEY}["']?\s*[:=]\s*)(["']?)((?:(?:Bearer|Basic|Token)\s+)?[^\s"',;&]+)\2`, "gi"),
    // A value already masked above keeps its closing escaped quote, which the value pattern would otherwise eat.
    (whole, prefix: string, quote: string, value: string) => (value === REDACTED.secret || value === `${REDACTED.secret}\\` ? whole : `${prefix}${quote}${REDACTED.secret}${quote}`),
  )
  // A long run of letters and digits that is not a word, a path or an id: a key someone pasted.
  text = text.replace(/[A-Za-z0-9_+/=-]{32,}/g, (run) => {
    if (UUID.test(run) || run === REDACTED.secret) return run
    if (/^[A-Za-z]+$/.test(run) || /^[0-9]+$/.test(run)) return run
    if (/^[a-z]+(-[a-z]+)+$/i.test(run)) return run
    // A commit hash and a route such as repos/owner/name/pulls/1/reviews are not credentials.
    if (/^[0-9a-f]{40}$/i.test(run) || run.split("/").length >= 3) return run
    return REDACTED.secret
  })
  return text
}

/** Absolute paths on any OS. A path is replaced whole: even a project folder's name says something about the person. */
function stripPaths(input: string): string {
  return input
    // A quoted path may have spaces in it ("Application Support"): the quotes say where it ends.
    .replace(/(["'`])((?:\\\\\?\\)?(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|root|var|private|tmp|opt|mnt|Volumes|srv|run|media|etc|usr|snap|workspace|workspaces|app)\/)[^"'`\r\n]*)\1/g, `$1${REDACTED.path}$1`)
    // Windows drive and UNC paths, including the `\\?\` prefix; stops at a quote, a bracket or the end of a line.
    .replace(/(?:\\\\\?\\)?(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|*?\r\n]*/g, REDACTED.path)
    .replace(/\\\\[A-Za-z0-9_.$-]+\\[^\s"'`<>|*?\r\n]*/g, REDACTED.path)
    // `~` and the Unix places a person's files live in.
    .replace(/(^|[\s"'`(=:[,])~[\\/][^\s"'`)<>\r\n]*/g, `$1${REDACTED.path}`)
    .replace(/(^|[\s"'`(=:[,])\/(?:Users|home|root|var|private|tmp|opt|mnt|Volumes|srv|run|media|etc|usr|snap|workspace|workspaces|app)\/[^\s"'`)<>\r\n]*/g, `$1${REDACTED.path}`)
}

/** Network addresses that identify a computer: IP addresses and the host names a LAN or tailnet gives it. */
function stripAddresses(input: string): string {
  return input
    .replace(/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b(?::\d+)?/g, (ip) => (/^(?:127\.0\.0\.1|0\.0\.0\.0)\b/.test(ip) ? ip : REDACTED.address))
    .replace(/\b(?:[a-f0-9]{1,4}:){3,7}[a-f0-9]{1,4}\b/gi, (v6) => (v6 === "::1" ? v6 : REDACTED.address))
    .replace(/\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:ts\.net|local|lan|internal|home\.arpa|localdomain)(?![\w-]|\.\w)/gi, REDACTED.address)
}

/**
 * `text` with local paths (home folders and any other absolute path), the person's name and computer names, e-mail addresses, credentials,
 * pairing links and network addresses replaced by a `<…>` marker. Always safe to call twice.
 */
export function redactForReport(text: string, names: ReportNames = {}): string {
  let out = text
  // The home folder first, whole: what follows it in a path is the person's own filing.
  for (const home of [...(names.homes ?? [])].sort((a, b) => b.length - a.length)) {
    const trimmed = home.trim().replace(/[\\/]+$/, "")
    if (trimmed.length >= 3) out = out.split(trimmed).join(REDACTED.path)
  }
  out = stripSecrets(out)
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, REDACTED.email)
  out = stripPaths(out)
  // Names before addresses: a computer's name often ends in ".local".
  out = replaceNames(out, nameList(names.users), REDACTED.user)
  out = replaceNames(out, nameList(names.machines), REDACTED.machine)
  out = stripAddresses(out)
  return out
}

/** A fence long enough that `text` cannot end the code block early. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  return "`".repeat(Math.max(3, longest + 1))
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = Math.ceil(limit * 0.7)
  return `${text.slice(0, head).trimEnd()}\n[…]\n${text.slice(text.length - (limit - head)).trimStart()}`
}

/** The kind and subject as one line. A machine's name is the person's own, so it is never named. */
function subjectLine(view: Pick<ProblemView, "kind" | "subject">, names: ReportNames): string {
  const subject = view.subject
  if (!subject) return view.kind
  const machineSubject = view.kind === "offline" || subject === "machine" || (names.machines ?? []).some((name) => name.toLowerCase() === subject.toLowerCase())
  return `${view.kind}: ${machineSubject ? REDACTED.machine : subject}`
}

/** The prefilled issue for `view`: a title from the headline and a body with the kind, the subject, the technical text and the environment. */
export function buildProblemReport(view: Pick<ProblemView, "kind" | "subject" | "title" | "detail">, environment: ReportEnvironment = {}, names: ReportNames = {}): ProblemReport {
  const clean = (text: string) => redactForReport(text, names)
  const title = graphemePrefix(clean(view.title).replace(/\s+/g, " ").trim(), 140)
  const detail = clip(clean(view.detail).trim(), DETAIL_LIMIT)
  const fence = fenceFor(detail)
  const software = [environment.app && `Koko ${environment.app}`, environment.daemon && `daemon ${environment.daemon}`].filter(Boolean).join(", ")
  const system = [environment.os, environment.arch].filter(Boolean).join(" ")
  const lines = [
    "**What I was doing**",
    "",
    "",
    "**Problem**",
    `- ${clean(subjectLine(view, names))}`,
    "",
    ...(detail ? ["**Technical detail**", fence, detail, fence, ""] : []),
    "**This computer**",
    ...(software ? [`- ${clean(software)}`] : []),
    ...(system ? [`- ${clean(system)}`] : []),
  ]
  return { title, body: lines.join("\n").trimEnd() }
}

const issueUrl = (title: string, body: string) => `${REPORT_REPO_URL}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`

/** The address that opens GitHub's new-issue page with `report` filled in; the body is shortened to fit when it has to be. */
export function reportIssueUrl(report: ProblemReport): string {
  const make = (body: string) => issueUrl(report.title, body)
  let body = report.body
  let url = make(body)
  while (url.length > URL_LIMIT && body.length > 200) {
    body = `${body.slice(0, Math.floor(body.length * 0.8)).trimEnd()}\n\n[…cut to fit the address]`
    url = make(body)
  }
  return url
}

/** The report as plain text for the clipboard: the same title and body the issue address carries. */
export function reportClipboardText(report: ProblemReport): string {
  return `${report.title}\n\n${report.body}`
}

export interface CrashReportInput {
  /** The crash file's text (version, OS, message, backtrace), unredacted. */
  crash: string
  /** The app log's last lines, unredacted. */
  log?: string
  /** The crash message, for the title. */
  titleHint?: string
}

/** Each attachment's starting share of the body, before the address limit trims further. */
const CRASH_LIMIT = 4000
const LOG_LIMIT = 4000

/** The head of `text`: a crash's cause and first frames come first. */
function headOf(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit).trimEnd()}\n[…]`
}

/** The newest whole lines of `text` that fit `limit`: a log's end is where the crash happened. */
function tailOf(text: string, limit: number): string {
  if (text.length <= limit) return text
  const tail = text.slice(text.length - limit)
  const firstBreak = tail.indexOf("\n")
  return `[…]\n${(firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail).trimStart()}`
}

/**
 * The prefilled issue for a crash from the previous run, with the crash file and the app log's tail attached. Both are
 * redacted here, before any preview, and the composed body is trimmed until the issue address carries it whole: the log
 * gives up its oldest lines first, then the crash gives up its last frames, so submitting and copying carry identical text.
 */
export function buildCrashReport(input: CrashReportInput, environment: ReportEnvironment = {}, names: ReportNames = {}): ProblemReport {
  const clean = (text: string) => redactForReport(text, names)
  const hint = clean(input.titleHint ?? "").replace(/\s+/g, " ").trim()
  const title = graphemePrefix(hint ? `Crash: ${hint}` : "Koko closed unexpectedly", 140)
  let crash = headOf(clean(input.crash).trim(), CRASH_LIMIT)
  let log = tailOf(clean(input.log ?? "").trim(), LOG_LIMIT)
  const software = [environment.app && `Koko ${environment.app}`, environment.daemon && `daemon ${environment.daemon}`].filter(Boolean).join(", ")
  const system = [environment.os, environment.arch].filter(Boolean).join(" ")
  const compose = () => {
    const crashFence = fenceFor(crash)
    const logFence = fenceFor(log)
    return [
      "**What I was doing**",
      "",
      "",
      "**Crash**",
      crashFence,
      crash,
      crashFence,
      "",
      ...(log ? ["**App log (last lines)**", logFence, log, logFence, ""] : []),
      "**This computer**",
      ...(software ? [`- ${clean(software)}`] : []),
      ...(system ? [`- ${clean(system)}`] : []),
    ].join("\n").trimEnd()
  }
  let body = compose()
  while (issueUrl(title, body).length > URL_LIMIT && (log.length > 0 || crash.length > 200)) {
    if (log.length > 0) log = tailOf(log.replace(/^\[…\]\n/, ""), Math.floor(log.length * 0.7))
    else crash = headOf(crash.replace(/\n\[…\]$/, ""), Math.floor(crash.length * 0.8))
    if (log.length <= 8) log = ""
    body = compose()
  }
  return { title, body }
}

/** One screenshot staged for a report: metadata only. The bytes stay on the device, in the dialog, until the person copies them. */
export interface StagedReportImage {
  /** "image/png", "image/jpeg", … as sniffed from the bytes, never from a file name. */
  mediaType: string
  /** Size in bytes. */
  bytes: number
}

/** How many screenshots one report may stage; more than this stops being a report and starts being an album. */
export const MAX_STAGED_REPORT_IMAGES = 8
/** The largest single staged screenshot, in bytes. */
export const MAX_STAGED_REPORT_IMAGE_BYTES = 10 * 1024 * 1024

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
}

/**
 * The name a staged screenshot carries in the composed report: `screenshot-1.png`, numbered in staging order. The original
 * file name never reaches the report: it can carry the person's name, a project, or a folder.
 */
export function stagedImageName(index: number, mediaType: string): string {
  return `screenshot-${index + 1}.${IMAGE_EXTENSIONS[mediaType] ?? "png"}`
}

/** "812 B", "123 KB", "1.4 MB": a staged screenshot's size as a person reads it. */
export function stagedImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  // Just under a megabyte rounds to 1024 KB; read it as 1.0 MB instead.
  if (bytes < 1024 * 1024 - 512) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * `report` with its staged screenshots counted and listed. The images themselves are not in the text and nothing has been
 * uploaded: the section names each one (`screenshot-1.png`, its type and size) so the person can copy each image out of the
 * dialog and attach it where they post the report. With nothing staged the report is returned unchanged.
 */
export function reportWithStagedImages(report: ProblemReport, images: readonly StagedReportImage[]): ProblemReport {
  if (!images.length) return report
  const count = images.length === 1 ? "1 screenshot" : `${images.length} screenshots`
  const lines = [
    "",
    "**Screenshots**",
    "",
    `${count} staged on this computer, not uploaded. Copy each image from the report dialog and attach it here:`,
    ...images.map((image, index) => `- ${stagedImageName(index, image.mediaType)} (${image.mediaType}, ${stagedImageSize(image.bytes)})`),
  ]
  return { title: report.title, body: `${report.body.trimEnd()}\n${lines.join("\n")}` }
}

/** How many unrecognized event types one report section lists; the rest are counted, not shown. */
const MAX_REPORT_DIAGNOSTIC_ENTRIES = 10
/** Each sample's share of the section. Samples arrive bounded and redacted; this keeps the issue address usable. */
const DIAGNOSTIC_SAMPLE_LIMIT = 600

/**
 * The report section for unrecognized provider events, or "" when there are none. Samples were redacted before the
 * daemon stored them and are redacted again here, like everything else in the report. This text is only ever added
 * when the person asks for it in the review sheet, where it lands in the editable body for them to check or remove.
 */
export function unrecognizedEventsSection(entries: readonly UnrecognizedEventEntry[], names: ReportNames = {}): string {
  if (!entries.length) return ""
  const clean = (text: string) => redactForReport(text, names)
  const lines = ["**Unrecognized provider events**", ""]
  for (const entry of entries.slice(0, MAX_REPORT_DIAGNOSTIC_ENTRIES)) {
    const lastSeen = new Date(entry.last_seen * 1000).toISOString()
    lines.push(`- ${clean(entry.harness)} \`${clean(entry.native_type)}\`: ${entry.count} seen, last ${lastSeen}`)
    const sample = entry.samples?.[0]
    if (sample !== undefined) {
      const text = clip(clean(JSON.stringify(sample)), DIAGNOSTIC_SAMPLE_LIMIT)
      const fence = fenceFor(text)
      lines.push(fence, text, fence)
    }
  }
  if (entries.length > MAX_REPORT_DIAGNOSTIC_ENTRIES) {
    lines.push(`- …and ${entries.length - MAX_REPORT_DIAGNOSTIC_ENTRIES} more types not shown`)
  }
  return lines.join("\n")
}

/** `report` with the unrecognized-events section appended; unchanged when there is nothing to add. */
export function reportWithUnrecognizedEvents(report: ProblemReport, entries: readonly UnrecognizedEventEntry[], names: ReportNames = {}): ProblemReport {
  const section = unrecognizedEventsSection(entries, names)
  if (!section) return report
  return { title: report.title, body: `${report.body.trimEnd()}\n\n${section}` }
}
