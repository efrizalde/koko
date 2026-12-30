// Provider-agnostic presentation of native tool calls from every Koko driver.
// Keeps the wire payload untouched while deriving a concise, tense-aware activity row.

import type { JsonValue, ToolCall } from "./types.ts"
import { isPreviewOpenTool, previewToolLabel } from "./previewTool.ts"
import { nativeName } from "./nativeToolResult.ts"
import { orchestrationLabel, orchestrationTool } from "./orchestrationTools.ts"
import { browserConsent, browserConsentCopy, browserTool, browserToolLabel } from "./browserTools.ts"
import { agentItemLabel, agentItemTool } from "./agentItemTools.ts"
import { clipGraphemesWithin } from "./text.ts"
import { toolSurface } from "./toolSurface.ts"

type JsonRecord = Record<string, unknown>

export type ToolActivityKind =
  | "command"
  | "read"
  | "search"
  | "list"
  | "write"
  | "edit"
  | "delete"
  | "move"
  | "fetch"
  | "delegate"
  | "plan"
  | "image"
  | "other"

export interface ToolActivityLine {
  verb: string
  detail: string
  mono: boolean
  kind: ToolActivityKind
  /** The call read an image: kind stays "read", the glyph and summary count it apart. */
  image?: boolean
}

const NESTED_INPUT_KEYS = [
  "raw",
  "raw_input",
  "rawInput",
  "input",
  "arguments",
  "args",
  "params",
  "item",
  "data",
  "call",
] as const
const COMMAND_TOOLS = new Set([
  "bash",
  "shell",
  "execute",
  "exec",
  "run",
  "command",
  "commandexecution",
  "runcommand",
  "runshellcommand",
])
const READ_TOOLS = new Set(["read", "readfile", "viewfile", "openfile"])
const WRITE_TOOLS = new Set(["write", "writefile", "createfile"])
export const EDIT_PATH_KEYS = ["file_path", "filePath", "path", "filepath", "target_file", "notebook_path", "TargetFile", "Path"] as const
const EDIT_TOOLS = new Set([
  "edit",
  "editfile",
  "multiedit",
  "applypatch",
  "strreplace",
  "strreplaceedit",
  "strreplaceeditor",
  "multipatch",
  "notebookedit",
  "searchreplace",
  "patch",
  "filechange",
])
const SEARCH_TOOLS = new Set([
  "grep",
  "glob",
  "search",
  "ripgrep",
  "find",
  "findfiles",
])
const LIST_TOOLS = new Set(["list", "listfiles", "ls"])
const FETCH_TOOLS = new Set(["webfetch", "fetch", "urlfetch", "httpfetch"])
const WEB_SEARCH_TOOLS = new Set(["websearch", "searchweb", "webrun"])
const AGENT_LAUNCH_TOOLS = new Set([
  "task",
  "agent",
  "subagent",
  "delegate",
  "spawnagent",
  "spawnsubagent",
])
const DELEGATE_TOOLS = new Set([
  ...AGENT_LAUNCH_TOOLS,
  "sendmessagetoagent",
  "sendsubagentmessage",
  "followuptask",
  "waitagent",
  "listagents",
  // Muse Code's
  "subagentwait",
  "subagentstatus",
  "subagentreadresult",
  "subagentsendmessage",
  "subagentcancel",
])
const PLAN_TOOLS = new Set(["todowrite", "todo", "plan", "updateplan", "taskcreate", "taskupdate"])
const IMAGE_GENERATION_TOOLS = new Set(["imagegeneration", "generateimage", "imagegen"])
const IMAGE_VIEW_TOOLS = new Set(["imageview", "viewimage"])
const READ_COMMANDS = new Set([
  "cat",
  "nl",
  "head",
  "tail",
  "sed",
  "less",
  "more",
])
export const COMMAND_INPUT_KEYS = ["command", "cmd", "commandLine", "command_line", "CommandLine"] as const
const DIR_CHANGE_COMMANDS = new Set(["cd", "chdir", "pushd", "set-location", "push-location", "sl"])
const SEARCH_COMMANDS = new Set(["rg", "grep", "ag", "ack"])

export function asRecord(value: unknown): JsonRecord | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value))
    return value as JsonRecord
  if (typeof value !== "string" || !value.trimStart().startsWith("{"))
    return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : null
  } catch {
    return null
  }
}

function commandLabel(value: string): string | undefined {
  const first = value.split("\n", 1)[0]?.trim()
  if (first !== "@'" && first !== '@"') return first || undefined
  const delimiter = first[1] + "@"
  const closing = value.split("\n").find((line) => line.startsWith(delimiter))
  const tail = closing?.slice(2).trimStart()
  return (tail?.startsWith("|") && tail.slice(1).trim()) || "PowerShell here-string"
}

function directString(record: JsonRecord, key: string): string | undefined {
  const value = record[key]
  if (typeof value === "string" && (COMMAND_INPUT_KEYS as readonly string[]).includes(key)) return commandLabel(value)
  if (typeof value === "string")
    return value.split("\n")[0]?.trim() || undefined
  if (Array.isArray(value) && value.every((part) => typeof part === "string"))
    return value.join(" ").trim() || undefined
  return undefined
}

function directText(record: JsonRecord, key: string): string | undefined {
  const value = record[key]
  if (typeof value === "string") return value.trim() || undefined
  if (Array.isArray(value) && value.every((part) => typeof part === "string"))
    return value.join("\n").trim() || undefined
  return undefined
}

/** Provider payloads differ mostly in how deeply they wrap the original tool input. */
/** An input and the records providers nest it in (`raw`, `input`, `arguments`, ...), outermost first. */
export function inputRecords(input: JsonValue): JsonRecord[] {
  const root = asRecord(input)
  if (!root) return []
  const records: JsonRecord[] = []
  const queue: { record: JsonRecord; depth: number }[] = [
    { record: root, depth: 0 },
  ]
  const seen = new Set<JsonRecord>()
  while (queue.length > 0) {
    const current = queue.shift()!
    if (seen.has(current.record)) continue
    seen.add(current.record)
    records.push(current.record)
    if (current.depth >= 4) continue
    for (const key of NESTED_INPUT_KEYS) {
      const nested = asRecord(current.record[key])
      if (nested) queue.push({ record: nested, depth: current.depth + 1 })
    }
  }
  return records
}

function inputString(
  input: JsonValue,
  keys: readonly string[]
): string | undefined {
  for (const record of inputRecords(input)) {
    for (const key of keys) {
      const value = directString(record, key)
      if (value) return value
    }
  }
  return undefined
}

function inputText(input: JsonValue, keys: readonly string[]): string | undefined {
  for (const record of inputRecords(input)) {
    for (const key of keys) {
      const value = directText(record, key)
      if (value) return value
    }
  }
  return undefined
}

/** Full provider-owned request for a focused agent or managed-process view. */
export function runtimeActivityPrompt(call: ToolCall): string | null {
  return inputText(call.input, ["prompt", "task", "instructions", "message", "assignment", "command", "cmd", "description"]) ?? null
}

function isTransportMetadata(value: string): boolean {
  const text = value.trim()
  return /^(?:agent[_ ]?id|task[_ ]?id)\s*:/i.test(text) && (/<usage>/i.test(text) || /\b(?:sendmessage|send_message)\b/i.test(text))
}

function resultText(value: unknown, depth = 0): string | null {
  if (depth > 6 || value == null) return null
  if (typeof value === "string") {
    const text = value.trim()
    return text && !isTransportMetadata(text) ? text : null
  }
  if (Array.isArray(value)) {
    const parts = value.map((part) => resultText(part, depth + 1)).filter((part): part is string => !!part)
    return parts.length > 0 ? parts.join("\n\n") : null
  }
  const record = asRecord(value)
  if (!record) return null

  // Some harnesses include clean structured content beside transport metadata.
  const structured = resultText(record.structured, depth + 1)
  if (structured) return structured
  for (const key of ["final_answer", "finalAnswer", "response", "result", "output", "content", "text", "message", "stdout", "raw"] as const) {
    const text = resultText(record[key], depth + 1)
    if (text) return text
  }
  return null
}

/** Readable result across Claude, Codex, OpenCode, pi/OMP, and ACP wrappers. */
export function runtimeActivityResult(output: JsonValue | null, stream = ""): string | null {
  return resultText(output) ?? (stream.trim() || null)
}

function inputQuery(input: JsonValue): string | undefined {
  const direct = inputString(input, ["query", "q", "pattern"])
  if (direct) return direct
  for (const record of inputRecords(input)) {
    for (const key of ["search_query", "image_query"] as const) {
      const entries = record[key]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        const item = asRecord(entry)
        if (!item) continue
        const query = directString(item, "q") ?? directString(item, "query")
        if (query) return query
      }
    }
  }
  return undefined
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "")
}

function compactText(value: string, max = 120): string {
  const oneLine = value.replace(/\s+/g, " ").trim()
  return clipGraphemesWithin(oneLine, max)
}

function titleCaseWords(value: string): string {
  return value
    .split(/[\s:_/-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
}

/** A provider namespace is useful context; its transport spelling is not. */
export function humanizeToolName(name: string): string {
  const lower = name.toLowerCase()
  if (lower === "web__run") return "Web search"
  const item = agentItemTool(name)
  if (item) return item.kind === "note" ? "Notes" : "Tasks"
  const namespaced = name.split("__").filter(Boolean)
  const slashNamespaced = name.startsWith("mcp:")
    ? name.slice(4).split("/").filter(Boolean)
    : []
  const parts = namespaced.length > 1 ? namespaced : slashNamespaced
  if (parts.length > 1) {
    const tool = titleCaseWords(parts.at(-1)!)
    if (lower.includes("github")) return `GitHub · ${tool}`
    if (/computer[_ -]?use|(^|[:/_])cua([_:/]|$)|koko_computer_/.test(lower)) return "Computer use"
    if (/browser|playwright/.test(lower)) return `Browser · ${tool}`
    const server = titleCaseWords(parts.at(-2)!.replace(/^codex[_-]apps?$/, "apps"))
    return `${server} · ${tool}`
  }
  return titleCaseWords(name) || "Tool"
}

function leafToolName(name: string): string {
  const doubleUnderscore = name.split("__").filter(Boolean)
  if (doubleUnderscore.length > 1) return normalized(doubleUnderscore.at(-1)!)
  const segments = name.replace(/^mcp:/i, "").split(/[/:.]/).filter(Boolean)
  return normalized(segments.at(-1) ?? name)
}

function matchesTool(set: ReadonlySet<string>, tool: string, leaf: string): boolean {
  return set.has(tool) || set.has(leaf)
}

/** Generated images are deliverables; image viewers and screenshots are work. */
export function isImageGenerationTool(call: ToolCall): boolean {
  return matchesTool(IMAGE_GENERATION_TOOLS, normalized(call.name), leafToolName(call.name))
}

/** True only for a call that creates agent work, not follow-up or wait calls. */
export function isAgentLaunchTool(call: ToolCall): boolean {
  const tool = normalized(call.name)
  const leaf = leafToolName(call.name)
  if (matchesTool(AGENT_LAUNCH_TOOLS, tool, leaf)) return true
  if (tool !== "other" && tool !== "tool") return false
  const title = normalized(inputString(call.input, ["title"]) ?? "")
  return ["task", "agent", "subagent", "delegate", "spawnagent"].some((prefix) => title.startsWith(prefix))
}

function compactPath(value: string | undefined): string {
  if (!value) return ""
  if (value === ".") return "current directory"
  if (value === "..") return "parent directory"
  const clean = value.replace(/^file:\/\//, "").replace(/[\\/]+$/, "")
  const parts = clean.split(/[\\/]/).filter(Boolean)
  if (parts.length === 0) return clean
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : parts.join("/")
}

function activityVerb(kind: ToolActivityKind, complete: boolean): string {
  switch (kind) {
    case "command":
      return complete ? "Ran" : "Running"
    case "read":
      return complete ? "Read" : "Reading"
    case "search":
      return complete ? "Searched" : "Searching"
    case "list":
      return complete ? "Listed" : "Listing"
    case "write":
      return complete ? "Wrote" : "Writing"
    case "edit":
      return complete ? "Edited" : "Editing"
    case "delete":
      return complete ? "Deleted" : "Deleting"
    case "move":
      return complete ? "Moved" : "Moving"
    case "fetch":
      return complete ? "Fetched" : "Fetching"
    case "delegate":
      return complete ? "Delegated" : "Delegating"
    case "plan":
      return complete ? "Updated the plan" : "Updating the plan"
    case "image":
      return complete ? "Viewed" : "Viewing"
    case "other":
      return complete ? "Used" : "Using"
  }
}

function line(
  kind: ToolActivityKind,
  detail: string,
  complete: boolean,
  mono = true,
  verb = activityVerb(kind, complete)
): ToolActivityLine {
  return { verb, detail, mono, kind }
}

/** A path whose own name ends in a raster image extension. An svg opens as text, so it stays a file. */
function isImagePath(value: string | undefined): boolean {
  if (!value) return false
  const name = value.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? ""
  return /.+\.(?:png|jpe?g|gif|webp)$/i.test(name)
}

/** A read row: an image path says so, keeping the read kind for chips and failure copy. */
function readLine(
  detail: string,
  complete: boolean,
  path: string | undefined = detail
): ToolActivityLine {
  if (!isImagePath(path)) return line("read", detail, complete)
  return {
    verb: complete ? "Read image" : "Reading image",
    detail,
    mono: true,
    kind: "read",
    image: true,
  }
}

interface CommandAction {
  type: string
  command?: string
  name?: string
  path?: string
  query?: string
}

function commandActions(input: JsonValue): CommandAction[] {
  for (const record of inputRecords(input)) {
    const candidate = record.actions ?? record.commandActions
    if (!Array.isArray(candidate)) continue
    const actions: CommandAction[] = []
    for (const value of candidate) {
      const action = asRecord(value)
      if (!action) continue
      const type = directString(action, "type") ?? "unknown"
      actions.push({
        type,
        command: directString(action, "command"),
        name: directString(action, "name"),
        path: directString(action, "path"),
        query: directString(action, "query"),
      })
    }
    if (actions.length > 0) return actions
  }
  return []
}

function commandActionLine(
  action: CommandAction,
  complete: boolean
): ToolActivityLine | null {
  const type = normalized(action.type)
  if (type === "read" || type === "readfile") {
    const name =
      action.name && !READ_TOOLS.has(normalized(action.name))
        ? action.name
        : undefined
    return readLine(name ?? compactPath(action.path), complete, action.path)
  }
  if (type === "search" || type === "find") {
    const path = compactPath(action.path)
    const detail =
      action.query && path
        ? `for ${action.query} in ${path}`
        : action.query
          ? `for ${action.query}`
          : path
            ? `in ${path}`
            : ""
    return line("search", detail, complete)
  }
  if (type === "listfiles" || type === "list")
    return line(
      "list",
      compactPath(action.path) || action.name || "current directory",
      complete
    )
  return null
}

type SpanPartKind = "bare" | "single" | "double" | "ansi"

interface SpanPart {
  kind: SpanPartKind
  /** Inner text for quoted parts; raw text for bare parts. */
  raw: string
}

interface ShellSpan {
  start: number
  end: number
  parts: SpanPart[]
  /** The token with POSIX quoting removed. */
  value: string
}

/** Index of the closing quote, or -1 when it never closes. */
function scanQuoted(
  value: string,
  from: number,
  quote: string,
  escapes: boolean
): number {
  for (let i = from; i < value.length; i += 1) {
    if (escapes && value[i] === "\\") {
      i += 1
      continue
    }
    if (value[i] === quote) return i
  }
  return -1
}

function unquoteAnsi(raw: string): string {
  return raw.replace(
    /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|.)/g,
    (whole, esc: string) => {
      switch (esc) {
        case "n":
          return "\n"
        case "t":
          return "\t"
        case "r":
          return "\r"
        case "a":
          return "\x07"
        case "b":
          return "\b"
        case "e":
          return "\x1b"
        case "f":
          return "\f"
        case "v":
          return "\v"
        case "\\":
          return "\\"
        case "'":
          return "'"
        case '"':
          return '"'
        default:
          if (esc.startsWith("x") || esc.startsWith("u"))
            return String.fromCodePoint(parseInt(esc.slice(1), 16))
          return whole
      }
    }
  )
}

function unquotePart(part: SpanPart): string {
  switch (part.kind) {
    case "single":
      return part.raw
    case "double":
      return part.raw.replace(/\\\n/g, "").replace(/\\([$"\\`])/g, "$1")
    case "ansi":
      return unquoteAnsi(part.raw)
    case "bare":
      return part.raw.replace(/\\(.)/g, "$1")
  }
}

/** Quote-aware tokens with offsets; null when a quote never closes. */
function shellSpans(value: string): ShellSpan[] | null {
  const spans: ShellSpan[] = []
  let i = 0
  while (i < value.length) {
    while (i < value.length && /\s/.test(value[i]!)) i += 1
    if (i >= value.length) break
    const start = i
    const parts: SpanPart[] = []
    while (i < value.length && !/\s/.test(value[i]!)) {
      const char = value[i]!
      if (char === "$" && value[i + 1] === "'") {
        const close = scanQuoted(value, i + 2, "'", true)
        if (close < 0) return null
        parts.push({ kind: "ansi", raw: value.slice(i + 2, close) })
        i = close + 1
      } else if (char === "'") {
        const close = value.indexOf("'", i + 1)
        if (close < 0) return null
        parts.push({ kind: "single", raw: value.slice(i + 1, close) })
        i = close + 1
      } else if (char === '"') {
        const close = scanQuoted(value, i + 1, '"', true)
        if (close < 0) return null
        parts.push({ kind: "double", raw: value.slice(i + 1, close) })
        i = close + 1
      } else {
        const bareStart = i
        while (i < value.length && !/\s/.test(value[i]!)) {
          const c = value[i]!
          if (c === "\\") {
            i += 2
            continue
          }
          if (c === "'" || c === '"' || (c === "$" && value[i + 1] === "'"))
            break
          i += 1
        }
        parts.push({ kind: "bare", raw: value.slice(bareStart, i) })
      }
    }
    spans.push({
      start,
      end: Math.min(i, value.length),
      parts,
      value: parts.map(unquotePart).join(""),
    })
  }
  return spans
}

interface Heredoc {
  delimiter: string
  stripTabs: boolean
}

/** The delimiter after `<<`/`<<-`, in any of its quoting forms. */
function heredocDelimiter(
  value: string,
  from: number
): { delimiter: string; end: number } | null {
  let i = from
  while (value[i] === " " || value[i] === "\t") i += 1
  if (i >= value.length) return null
  const char = value[i]!
  if (char === "$" && value[i + 1] === "'") {
    const close = scanQuoted(value, i + 2, "'", true)
    if (close < 0) return null
    return { delimiter: unquoteAnsi(value.slice(i + 2, close)), end: close + 1 }
  }
  if (char === "'") {
    const close = value.indexOf("'", i + 1)
    if (close < 0) return null
    return { delimiter: value.slice(i + 1, close), end: close + 1 }
  }
  if (char === '"') {
    const close = scanQuoted(value, i + 1, '"', true)
    if (close < 0) return null
    return {
      delimiter: value.slice(i + 1, close).replace(/\\([$"\\`])/g, "$1"),
      end: close + 1,
    }
  }
  let delimiter = ""
  while (i < value.length) {
    const c = value[i]!
    if (c === "\\" && i + 1 < value.length) {
      delimiter += value[i + 1]
      i += 2
      continue
    }
    if (/[\s;|&<>()]/.test(c)) break
    delimiter += c
    i += 1
  }
  return delimiter ? { delimiter, end: i } : null
}

function shellSegments(value: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: "" | "single" | "double" | "ansi" = ""
  let arithmetic = 0
  const heredocs: Heredoc[] = []
  const push = (end: number) => {
    const segment = value.slice(start, end).trim()
    if (segment) segments.push(segment)
  }
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]!
    if (quote === "single") {
      if (char === "'") quote = ""
      continue
    }
    if (quote === "double" || quote === "ansi") {
      if (char === "\\") {
        i += 1
        continue
      }
      if (char === (quote === "double" ? '"' : "'")) quote = ""
      continue
    }
    if (char === "\\") {
      i += 1
      continue
    }
    if (char === "$" && value[i + 1] === "'") {
      quote = "ansi"
      i += 1
      continue
    }
    if (char === "(" && value[i + 1] === "(") {
      arithmetic += 1
      i += 1
      continue
    }
    if (char === ")" && value[i + 1] === ")" && arithmetic > 0) {
      arithmetic -= 1
      i += 1
      continue
    }
    if (char === "'") {
      quote = "single"
      continue
    }
    if (char === '"') {
      quote = "double"
      continue
    }
    if (char === "<" && value[i + 1] === "<" && arithmetic === 0) {
      // A herestring feeds one word, not a body.
      if (value[i + 2] === "<") {
        i += 2
        continue
      }
      const stripTabs = value[i + 2] === "-"
      const parsed = heredocDelimiter(value, i + (stripTabs ? 3 : 2))
      if (parsed) {
        heredocs.push({ delimiter: parsed.delimiter, stripTabs })
        i = parsed.end - 1
        continue
      }
    }
    if (char === "\n" && heredocs.length > 0) {
      // The segment is the command line; the bodies that follow are input,
      // so separators and quotes inside them never split or mislabel it.
      push(i)
      i += 1
      for (const heredoc of heredocs) {
        while (i < value.length) {
          let lineEnd = value.indexOf("\n", i)
          if (lineEnd < 0) lineEnd = value.length
          const line = value.slice(i, lineEnd).replace(/\r$/, "")
          const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line
          i = lineEnd + 1
          if (candidate === heredoc.delimiter) break
        }
      }
      heredocs.length = 0
      start = i
      i -= 1
      continue
    }
    const pair = value.slice(i, i + 2)
    if (
      char === ";" ||
      char === "\n" ||
      char === "|" ||
      pair === "&&" ||
      pair === "||"
    ) {
      push(i)
      i += pair === "&&" || pair === "||" ? 1 : 0
      start = i + 1
    }
  }
  push(value.length)
  return segments
}

function shellTokens(value: string): string[] {
  const tokens: string[] = []
  const pattern = /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\s]+)/g
  for (const match of value.matchAll(pattern))
    tokens.push(
      (match[1] ?? match[2] ?? match[3] ?? "").replace(/\\(["'])/g, "$1")
    )
  return tokens
}

function executable(value: string): string {
  return value.split(/[\\/]/).at(-1)?.toLowerCase() ?? ""
}

/** The `-c` payload: a quoted token unquotes; anything else is the raw rest of the line. */
function payloadFromSpan(
  command: string,
  span: ShellSpan | undefined
): string | null {
  if (!span) return null
  // A bare `-` reads the script from stdin; there is no command to name.
  if (
    span.parts.length === 1 &&
    span.parts[0]!.kind === "bare" &&
    span.parts[0]!.raw === "-"
  )
    return null
  if (span.parts.length === 1 && span.parts[0]!.kind !== "bare")
    return unquotePart(span.parts[0]!)
  return command.slice(span.start).trim()
}

/** The short-option cluster of a `-abc` token (or `+abc` where allowed), or null for any other token shape. */
function spanCluster(span: ShellSpan, allowPlus = false): string | null {
  const first = span.parts[0]
  if (!first || first.kind !== "bare" || first.raw.startsWith("--"))
    return null
  if (!first.raw.startsWith("-") && !(allowPlus && first.raw.startsWith("+")))
    return null
  return first.raw.slice(1)
}

/** What follows `bareCharsUsed` characters of a token's bare head, unquoted. */
function attachedAfter(span: ShellSpan, bareCharsUsed: number): string {
  const first = span.parts[0]!
  const rest = first.raw.slice(bareCharsUsed).replace(/\\(.)/g, "$1")
  return rest + span.parts.slice(1).map(unquotePart).join("")
}

const POSIX_VALUE_SHORTS: Record<string, ReadonlySet<string>> = {
  // zsh `-O` takes no value; the letters after it are read one by one.
  zsh: new Set(["o"]),
  bash: new Set(["o", "O"]),
  sh: new Set(["o"]),
}

const POSIX_VALUE_LONGS: Record<string, ReadonlySet<string>> = {
  zsh: new Set(["--emulate"]),
  bash: new Set(["--rcfile", "--init-file"]),
  sh: new Set(),
}

/**
 * Walk a POSIX shell's options to its `-c` payload. These shells keep
 * reading options after `-c` until the first non-option argument, which
 * is the payload; value-taking options consume their values (so a value
 * that looks like `-c` is never mistaken for the payload flag). zsh also
 * reads `+` clusters, and its `b` letter ends option processing after
 * the cluster that carries it. Any shape we do not recognize bails to
 * null and the original command stands.
 */
function unwrapPosixShell(
  command: string,
  spans: ShellSpan[],
  shell: string
): string | null {
  const valueShorts = POSIX_VALUE_SHORTS[shell]!
  const valueLongs = POSIX_VALUE_LONGS[shell]!
  const zsh = shell === "zsh"
  let sawC = false
  let optionsEnded = false
  for (let idx = 1; idx < spans.length; idx += 1) {
    const span = spans[idx]!
    const raw = command.slice(span.start, span.end)
    if (optionsEnded) return sawC ? payloadFromSpan(command, span) : null
    if (raw === "--") {
      optionsEnded = true
      continue
    }
    if (raw.toLowerCase() === "/c" && !sawC)
      return payloadFromSpan(command, spans[idx + 1])
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=")
      const name = eq >= 0 ? raw.slice(0, eq) : raw
      if (!valueLongs.has(name)) return null
      if (eq < 0) {
        idx += 1
        if (idx >= spans.length) return null
      }
      continue
    }
    const cluster = spanCluster(span, zsh)
    if (cluster === null)
      // First non-option argument: the payload when `-c` was seen, else a script file.
      return sawC ? payloadFromSpan(command, span) : null
    if (cluster === "") return null
    let endAfterCluster = false
    let consumedNext = false
    let bail = false
    for (let j = 0; j < cluster.length; j += 1) {
      const ch = cluster[j]!
      if (ch === "c") {
        sawC = true
        if (span.parts.length > 1) {
          // A quoted payload glued to the cluster: only readable when `c` ends the bare head.
          if (j === cluster.length - 1) return attachedAfter(span, j + 2)
          bail = true
          break
        }
        continue
      }
      if (zsh && ch === "b") {
        endAfterCluster = true
        continue
      }
      if (valueShorts.has(ch)) {
        // An attached value stays in this token; a trailing one takes the next.
        if (j === cluster.length - 1 && span.parts.length === 1)
          consumedNext = true
        break
      }
      if (!/[a-zA-Z]/.test(ch)) {
        bail = true
        break
      }
    }
    if (bail) return null
    if (consumedNext) {
      idx += 1
      if (idx >= spans.length) return null
    }
    if (endAfterCluster) optionsEnded = true
  }
  return null
}

const FISH_VALUE_SHORTS = new Set(["C", "d"])
const FISH_VALUE_LONGS = new Set(["--init-command", "--debug-level"])

/** Walk fish's options to its `-c` payload; fish takes the payload with the flag. */
function unwrapFishShell(command: string, spans: ShellSpan[]): string | null {
  for (let idx = 1; idx < spans.length; idx += 1) {
    const span = spans[idx]!
    const raw = command.slice(span.start, span.end)
    if (raw === "--") return null
    if (raw.toLowerCase() === "/c") return payloadFromSpan(command, spans[idx + 1])
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=")
      const name = eq >= 0 ? raw.slice(0, eq) : raw
      if (name === "--command") {
        if (eq >= 0) return span.value.slice(name.length + 1)
        return payloadFromSpan(command, spans[idx + 1])
      }
      if (!FISH_VALUE_LONGS.has(name)) return null
      if (eq < 0) {
        idx += 1
        if (idx >= spans.length) return null
      }
      continue
    }
    const cluster = spanCluster(span)
    if (cluster === null || cluster === "") return null
    let consumedNext = false
    let payload: string | null = null
    let bail = false
    for (let j = 0; j < cluster.length; j += 1) {
      const ch = cluster[j]!
      if (ch === "c") {
        payload =
          j === cluster.length - 1 && span.parts.length === 1
            ? payloadFromSpan(command, spans[idx + 1])
            : attachedAfter(span, j + 2)
        break
      }
      if (FISH_VALUE_SHORTS.has(ch)) {
        if (j === cluster.length - 1 && span.parts.length === 1)
          consumedNext = true
        break
      }
      if (!/[a-zA-Z]/.test(ch)) {
        bail = true
        break
      }
    }
    if (bail) return null
    if (payload !== null) return payload
    if (consumedNext) {
      idx += 1
      if (idx >= spans.length) return null
    }
  }
  return null
}

function psEscape(char: string): string {
  switch (char) {
    case "n":
      return "\n"
    case "t":
      return "\t"
    case "r":
      return "\r"
    case "a":
      return "\x07"
    case "b":
      return "\b"
    case "e":
      return "\x1b"
    case "f":
      return "\f"
    case "v":
      return "\v"
    case "0":
      return "\0"
    default:
      return char
  }
}

/**
 * A leading PowerShell quoted string: single quotes escape by doubling and
 * keep backticks literal; double quotes escape with backticks (or doubled
 * quotes). Backslashes are never escapes.
 */
function psFirstToken(text: string): { value: string; rest: string } | null {
  const quote = text[0]
  if (quote === "'") {
    let value = ""
    for (let i = 1; i < text.length; i += 1) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          value += "'"
          i += 1
          continue
        }
        return { value, rest: text.slice(i + 1) }
      }
      value += text[i]
    }
    return null
  }
  if (quote === '"') {
    let value = ""
    for (let i = 1; i < text.length; i += 1) {
      const char = text[i]!
      if (char === "`" && i + 1 < text.length) {
        value += psEscape(text[i + 1]!)
        i += 1
        continue
      }
      if (char === '"') {
        if (text[i + 1] === '"') {
          value += '"'
          i += 1
          continue
        }
        return { value, rest: text.slice(i + 1) }
      }
      value += char
    }
    return null
  }
  return null
}

/** Unquote when the whole text is one PowerShell quoted string; otherwise keep it as written. */
function psUnquoteQuoted(text: string): string {
  const trimmed = text.trim()
  const first = psFirstToken(trimmed)
  if (first && first.rest.trim() === "") return first.value
  return trimmed
}

type PsParamKind = "command" | "switch" | "value" | "bail"

/** PowerShell host parameters (pwsh and Windows PowerShell) and how the walk treats each. */
const PS_PARAMS: Record<string, PsParamKind> = {
  command: "command",
  encodedcommand: "bail",
  encodedarguments: "bail",
  file: "bail",
  version: "bail",
  help: "bail",
  nologo: "switch",
  noexit: "switch",
  noprofile: "switch",
  noninteractive: "switch",
  sta: "switch",
  mta: "switch",
  interactive: "switch",
  login: "switch",
  sshservermode: "switch",
  executionpolicy: "value",
  windowstyle: "value",
  workingdirectory: "value",
  configurationname: "value",
  inputformat: "value",
  outputformat: "value",
  settingsfile: "value",
  custompipename: "value",
}

/** Documented shorthands PowerShell accepts alongside prefix matching. */
const PS_SHORTHANDS: Record<string, string> = {
  c: "command",
  e: "encodedcommand",
  ec: "encodedcommand",
  enc: "encodedcommand",
  f: "file",
  ep: "executionpolicy",
  ex: "executionpolicy",
  i: "inputformat",
  o: "outputformat",
  s: "settingsfile",
  w: "windowstyle",
  wo: "workingdirectory",
}

/**
 * Resolve a PowerShell host parameter the way PowerShell does: exact
 * name, documented shorthand, or an unambiguous prefix. Ambiguous and
 * unknown names resolve to null and the caller bails, so a flag
 * PowerShell would reject is never read as `-Command`.
 */
function resolvePsParam(name: string): PsParamKind | null {
  const exact = PS_PARAMS[name]
  if (exact) return exact
  const shorthand = PS_SHORTHANDS[name]
  if (shorthand) return PS_PARAMS[shorthand]!
  let found: PsParamKind | null = null
  for (const [param, kind] of Object.entries(PS_PARAMS)) {
    if (!param.startsWith(name)) continue
    if (found !== null) return null
    found = kind
  }
  return found
}

/** Walk PowerShell's options to `-Command`; script-source parameters and unknown options bail. */
function unwrapPowerShell(command: string, spans: ShellSpan[]): string | null {
  for (let idx = 1; idx < spans.length; idx += 1) {
    const span = spans[idx]!
    const raw = command.slice(span.start, span.end)
    if (raw.toLowerCase() === "/c")
      return psUnquoteQuoted(command.slice(span.end)) || null
    const head = span.parts[0]
    if (!head || head.kind !== "bare" || !head.raw.startsWith("-") || head.raw === "-")
      return null
    const headBody = head.raw.slice(1)
    const colon = headBody.indexOf(":")
    const name = (colon >= 0 ? headBody.slice(0, colon) : headBody).toLowerCase()
    const kind = resolvePsParam(name)
    if (kind === null || kind === "bail") return null
    if (kind === "command") {
      const rest =
        colon >= 0
          ? command.slice(span.start + 1 + colon + 1)
          : span.parts.length > 1
            ? command.slice(span.start + head.raw.length)
            : command.slice(span.end)
      const payload = psUnquoteQuoted(rest)
      // An empty payload, or `-` reading the script from stdin, names no command.
      return payload && payload !== "-" ? payload : null
    }
    if (kind === "switch") {
      if (colon >= 0 || span.parts.length > 1) return null
      continue
    }
    // A value option: colon and attached-quote forms carry the value; otherwise the next token does.
    if (colon < 0 && span.parts.length === 1) {
      idx += 1
      if (idx >= spans.length) return null
    }
  }
  return null
}

const SCRIPT_VALUE_SHORTS = new Set(["O", "I", "B", "T"])
const SCRIPT_VALUE_LONGS = new Set([
  "--log-out",
  "--log-in",
  "--log-io",
  "--log-timing",
])
const SCRIPT_BOOL_LONGS = new Set([
  "--quiet",
  "--return",
  "--echo",
  "--flush",
  "--append",
  "--force",
  "--interactive",
])

/** Walk `script`'s options to its `-c` payload; without one, the invocation is not a wrapper. */
function unwrapScript(command: string, spans: ShellSpan[]): string | null {
  for (let idx = 1; idx < spans.length; idx += 1) {
    const span = spans[idx]!
    const raw = command.slice(span.start, span.end)
    if (raw === "--") return null
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=")
      const name = eq >= 0 ? raw.slice(0, eq) : raw
      if (name === "--command") {
        if (eq >= 0) return span.value.slice(name.length + 1)
        return spans[idx + 1]?.value ?? null
      }
      if (SCRIPT_VALUE_LONGS.has(name)) {
        if (eq < 0) {
          idx += 1
          if (idx >= spans.length) return null
        }
        continue
      }
      if (SCRIPT_BOOL_LONGS.has(name) && eq < 0) continue
      return null
    }
    const cluster = spanCluster(span)
    if (cluster === null || cluster === "") return null
    let consumedNext = false
    let payload: string | null = null
    let bail = false
    for (let j = 0; j < cluster.length; j += 1) {
      const ch = cluster[j]!
      if (ch === "c") {
        payload =
          j === cluster.length - 1 && span.parts.length === 1
            ? (spans[idx + 1]?.value ?? null)
            : attachedAfter(span, j + 2)
        break
      }
      if (SCRIPT_VALUE_SHORTS.has(ch)) {
        if (j === cluster.length - 1 && span.parts.length === 1)
          consumedNext = true
        break
      }
      if (!/[a-zA-Z]/.test(ch)) {
        bail = true
        break
      }
    }
    if (bail) return null
    if (payload !== null) return payload
    if (consumedNext) {
      idx += 1
      if (idx >= spans.length) return null
    }
  }
  return null
}

function unwrapCmdShell(command: string, spans: ShellSpan[]): string | null {
  let sawS = false
  for (let idx = 1; idx < spans.length; idx += 1) {
    const span = spans[idx]!
    const flag = command.slice(span.start, span.end).toLowerCase()
    if (flag === "/c" || flag === "/k") {
      let rest = command.slice(span.end).trim()
      if (!rest) return null
      if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
        if (sawS || rest.indexOf('"', 1) === rest.length - 1) {
          rest = rest.slice(1, -1).trim()
        }
      }
      return rest || null
    }
    if (flag === "/s") {
      sawS = true
      continue
    }
    if (
      flag === "/d" ||
      flag === "/q" ||
      flag === "/a" ||
      flag === "/u" ||
      flag === "/e:on" ||
      flag === "/e:off" ||
      flag === "/f:on" ||
      flag === "/f:off" ||
      flag === "/v:on" ||
      flag === "/v:off"
    ) {
      continue
    }
    return null
  }
  return null
}

function unwrapOnce(command: string): string | null {
  // PowerShell call operator: `&"C:\tools\app.exe" run`, `& 'path' args`.
  if (command.startsWith("&") && command[1] !== "&") {
    const rest = command.slice(1).trimStart()
    const first = psFirstToken(rest)
    if (first) {
      const tail = first.rest.trim()
      return tail ? `${first.value} ${tail}` : first.value
    }
    return rest || null
  }
  const spans = shellSpans(command)
  if (!spans || spans.length < 2) return null
  const name = executable(spans[0]!.value).replace(/\.exe$/, "")
  if (name === "cmd") return unwrapCmdShell(command, spans)
  if (name === "pwsh" || name === "powershell")
    return unwrapPowerShell(command, spans)
  if (name === "script") return unwrapScript(command, spans)
  if (name === "fish") return unwrapFishShell(command, spans)
  if (name === "zsh" || name === "bash" || name === "sh")
    return unwrapPosixShell(command, spans, name)
  return null
}

/** The first top-level `&&` join, quote- and nesting-aware; null when there is none. */
function firstAndJoin(
  command: string
): { head: string; rest: string } | null {
  let quote: "" | "single" | "double" | "ansi" | "backtick" = ""
  let depth = 0
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!
    if (quote === "single") {
      if (char === "'") quote = ""
      continue
    }
    if (quote === "double" || quote === "ansi" || quote === "backtick") {
      if (char === "\\") {
        i += 1
        continue
      }
      if (char === (quote === "double" ? '"' : quote === "ansi" ? "'" : "`"))
        quote = ""
      continue
    }
    if (char === "\\") {
      i += 1
      continue
    }
    if (char === "$" && command[i + 1] === "'") {
      quote = "ansi"
      i += 1
      continue
    }
    if (char === "'") {
      quote = "single"
      continue
    }
    if (char === '"') {
      quote = "double"
      continue
    }
    if (char === "`") {
      quote = "backtick"
      continue
    }
    if (char === "(") depth += 1
    else if (char === ")") depth = Math.max(0, depth - 1)
    else if (char === "&" && command[i + 1] === "&" && depth === 0)
      return { head: command.slice(0, i), rest: command.slice(i + 2) }
  }
  return null
}

/** A `command -v name` / `command -V name` lookup, redirections aside. */
function isLookupGuard(segment: string): boolean {
  const spans = shellSpans(segment)
  if (!spans) return false
  const operands: ShellSpan[] = []
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!
    const raw = segment.slice(span.start, span.end)
    if (/^\d*(?:>>?|<<?-?|&>>?)$/.test(raw)) {
      i += 1
      continue
    }
    if (/^\d*(?:>>?|<<?-?|&>>?|>&|<&)/.test(raw)) continue
    operands.push(span)
  }
  if (operands.length !== 3) return false
  if (executable(operands[0]!.value) !== "command") return false
  const cluster = spanCluster(operands[1]!)
  if (cluster === null || !/^[pvV]+$/.test(cluster)) return false
  if ((cluster.includes("v") ? 1 : 0) + (cluster.includes("V") ? 1 : 0) !== 1)
    return false
  const name = operands[2]!
  return name.value.length > 0 && !name.value.startsWith("-")
}

/**
 * `command -v foo && foo …` names the command that ran, not the lookup
 * that guarded it. Returns the command after the guard, or null when
 * the command does not start with a lookup guard joined by `&&`.
 */
export function stripLookupGuard(command: string): string | null {
  const join = firstAndJoin(command)
  if (!join || !isLookupGuard(join.head)) return null
  const rest = join.rest.trim()
  return rest || null
}

/** `zsh -lc "…"` and friends: the command the shell was asked to run. */
export function unwrapShellCommand(value: string): string {
  let command = value.trim()
  for (let pass = 0; pass < 3; pass += 1) {
    const next = unwrapOnce(command) ?? stripLookupGuard(command)
    if (next === null) break
    command = next.trim()
    if (!command) break
  }
  return command
}

const REDIRECT_OPERATOR = /^\d*(?:>>?|<<?-?|&>>?)$/
const REDIRECT_ATTACHED = /^\d*(?:>>?|<<?-?|&>>?|>&|<&)/

/**
 * The offset where the program after a `time`/`nice` prefix starts, or null
 * to keep today's label. Conservative on purpose: only the option shapes
 * below are recognized, and anything else (no program, an unknown option, a
 * missing value, an environment assignment) bails whole, since naming the
 * wrong program is worse than naming the wrapper.
 */
function wrapperProgramOffset(segment: string): number | null {
  const spans = shellSpans(segment)
  if (!spans || spans.length === 0) return null
  let i = 0
  let sawWrapper = false
  while (i < spans.length) {
    const tool = executable(spans[i]!.value)
    if (tool !== "time" && tool !== "nice") break
    sawWrapper = true
    let j = i + 1
    let optionsEnded = false
    let program = -1
    while (j < spans.length) {
      const span = spans[j]!
      const raw = segment.slice(span.start, span.end)
      const value = span.value
      if (!optionsEnded && REDIRECT_OPERATOR.test(raw)) { j += 2; continue }
      if (!optionsEnded && REDIRECT_ATTACHED.test(raw) && raw.length > 1) { j += 1; continue }
      if (optionsEnded) { program = j; break }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return null
      const quoted = raw.startsWith("'") || raw.startsWith('"') || raw.startsWith("$'")
      if (quoted) {
        if (/^[-+]/.test(value)) return null
        program = j; break
      }
      if (raw === "--") { optionsEnded = true; j += 1; continue }
      if (tool === "nice" && /^[+-]\d+$/.test(raw)) { j += 1; continue }
      if (raw.startsWith("--")) {
        const eq = raw.indexOf("=")
        const name = eq >= 0 ? raw.slice(2, eq) : raw.slice(2)
        const attached = eq >= 0 ? raw.slice(eq + 1) : undefined
        const booleanLongs = tool === "time" ? ["portability", "verbose", "append"] : []
        const valueLongs = tool === "time" ? ["format", "output"] : ["adjustment"]
        if (booleanLongs.includes(name) && attached === undefined) { j += 1; continue }
        if (valueLongs.includes(name)) {
          const val = attached ?? spans[j + 1]?.value
          if (val === undefined || val === "") return null
          if (tool === "nice" && !/^[+-]?\d+$/.test(val)) return null
          j += attached === undefined ? 2 : 1
          continue
        }
        return null
      }
      const cluster = spanCluster(span)
      if (cluster !== null && cluster !== "") {
        if (tool === "nice") {
          if (!cluster.startsWith("n")) return null
          const attached = attachedAfter(span, 2)
          const val = attached || spans[j + 1]?.value
          if (val === undefined || !/^[+-]?\d+$/.test(val)) return null
          j += attached ? 1 : 2
          continue
        }
        let consumedNext = false
        let ok = true
        for (let k = 0; k < cluster.length; k += 1) {
          const letter = cluster[k]!
          if ("pval".includes(letter)) continue
          if (letter === "f" || letter === "o") {
            const attached = attachedAfter(span, k + 2)
            const val = attached || spans[j + 1]?.value
            if (val === undefined || val === "") { ok = false; break }
            consumedNext = !attached
            break
          }
          ok = false; break
        }
        if (!ok) return null
        j += consumedNext ? 2 : 1
        continue
      }
      if (raw.startsWith("-") || raw.startsWith("+")) return null
      program = j; break
    }
    if (program < 0 || program >= spans.length) return null
    i = program
  }
  return sawWrapper ? spans[i]!.start : null
}

/** A segment with its `time`/`nice` prefix removed for naming, or the segment itself. */
function stripWrapper(segment: string): string {
  const offset = wrapperProgramOffset(segment.trimStart())
  return offset === null ? segment : segment.trimStart().slice(offset)
}

/** Strip leading `cd`/`pushd`/`Set-Location` and lookup-guard prefixes. */
export function stripLeadingShellPrefixes(command: string): string {
  let rest = command.trim()
  for (let pass = 0; pass < 4; pass += 1) {
    const guarded = stripLookupGuard(rest)
    if (guarded !== null) {
      rest = guarded.trim()
      continue
    }
    let quote: "" | "single" | "double" | "ansi" | "backtick" = ""
    let depth = 0
    let sepStart = -1
    let sepEnd = -1
    let bailed = false
    for (let i = 0; i < rest.length; i += 1) {
      const char = rest[i]!
      if (quote === "single") {
        if (char === "'") quote = ""
        continue
      }
      if (quote === "double" || quote === "ansi" || quote === "backtick") {
        if (char === "\\") {
          i += 1
          continue
        }
        if (char === (quote === "double" ? '"' : quote === "ansi" ? "'" : "`"))
          quote = ""
        continue
      }
      if (char === "\\") {
        i += 1
        continue
      }
      if (char === "$" && rest[i + 1] === "'") {
        quote = "ansi"
        i += 1
        continue
      }
      if (char === "'") {
        quote = "single"
        continue
      }
      if (char === '"') {
        quote = "double"
        continue
      }
      if (char === "`") {
        if (depth === 0) {
          bailed = true
          break
        }
        quote = "backtick"
        continue
      }
      if (char === "$" && rest[i + 1] === "(" && depth === 0) {
        bailed = true
        break
      }
      if (char === "(") {
        depth += 1
        continue
      }
      if (char === ")") {
        depth = Math.max(0, depth - 1)
        continue
      }
      if (depth !== 0) continue
      if (char === ";" || char === "\n") {
        sepStart = i
        sepEnd = i + 1
        break
      }
      if (char === "&" && rest[i + 1] === "&") {
        sepStart = i
        sepEnd = i + 2
        break
      }
      if (char === "|" || char === "&" || char === "<" || char === ">") {
        bailed = true
        break
      }
    }
    if (bailed || sepStart < 0) break
    const head = rest.slice(0, sepStart).trim()
    const headTool = executable(meaningfulCommandTokens(head)[0] ?? "").replace(/\.exe$/, "")
    if (!DIR_CHANGE_COMMANDS.has(headTool)) break
    rest = rest.slice(sepEnd).trim()
  }
  return rest
}

function hasShellComposition(command: string): boolean {
  let quote: "" | "single" | "double" | "ansi" = ""
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!
    if (quote === "single") {
      if (char === "'") quote = ""
      continue
    }
    if (quote === "double") {
      if (char === "\\") {
        i += 1
        continue
      }
      if (char === "`" || (char === "$" && command[i + 1] === "(")) return true
      if (char === '"') quote = ""
      continue
    }
    if (quote === "ansi") {
      if (char === "\\") {
        i += 1
        continue
      }
      if (char === "'") quote = ""
      continue
    }
    if (char === "\\") {
      i += 1
      continue
    }
    if (char === "$" && command[i + 1] === "'") {
      quote = "ansi"
      i += 1
      continue
    }
    if (char === "'") {
      quote = "single"
      continue
    }
    if (char === '"') {
      quote = "double"
      continue
    }
    if (
      char === ";" ||
      char === "&" ||
      char === "|" ||
      char === "\n" ||
      char === "\r" ||
      char === "<" ||
      char === ">" ||
      char === "`"
    ) {
      return true
    }
    if (char === "$" && command[i + 1] === "(") return true
  }
  return quote !== ""
}

/** Return the command without leading dir/lookup prefixes when it runs one command. */
export function singleShellCommand(command: string): string | null {
  const rest = stripLeadingShellPrefixes(command)
  if (!rest || hasShellComposition(rest)) return null
  return rest
}

const GIT_VALUE_LONGS = new Set([
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--exec-path",
])
const GIT_BOOL_LONGS = new Set([
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
])

/** The git subcommand and remaining arguments after global options, or null when not a recognized git invocation. */
export function gitSubcommandArgs(tokens: readonly string[]): { subcommand: string; args: string[] } | null {
  if (executable(tokens[0] ?? "").replace(/\.exe$/, "") !== "git") return null
  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!
    if (arg === "-C" || arg === "-c") {
      i += 1
      if (i >= tokens.length) return null
      continue
    }
    if (/^-[Cc].+/.test(arg)) continue
    if (arg === "-p" || arg === "-P") continue
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      const name = eq >= 0 ? arg.slice(0, eq) : arg
      if (GIT_VALUE_LONGS.has(name)) {
        if (eq < 0) {
          i += 1
          if (i >= tokens.length) return null
        }
        continue
      }
      if (GIT_BOOL_LONGS.has(name) && eq < 0) continue
      return null
    }
    if (arg.startsWith("-")) return null
    return { subcommand: arg, args: tokens.slice(i + 1) }
  }
  return null
}

/** The git subcommand after global options, or null when not a recognized git invocation. */
export function gitSubcommand(tokens: readonly string[]): string | null {
  return gitSubcommandArgs(tokens)?.subcommand ?? null
}

/** The file path inside a single `git show <rev>:<path>` or `git show :[0-3:]<path>` argument, or null otherwise. */
export function gitShowBlobPath(args: readonly string[]): string | null {
  if (args.length !== 1) return null
  const spec = args[0]!
  if (!spec || spec.startsWith("-")) return null
  if (/^[a-z]+:\/\//i.test(spec) || /^[A-Za-z]:[\\/]/.test(spec)) return null
  const stage = /^:(?:[0-3]:)?(.+)$/.exec(spec)
  if (stage) {
    const path = stage[1]!
    if (!path || path.startsWith("/") || path.endsWith("/")) return null
    return path.replace(/^\.\//, "")
  }
  const rev = /^([A-Za-z0-9._/@~^+-]+):(.+)$/.exec(spec)
  if (!rev) return null
  const [, revision, path] = rev
  if (revision!.includes("..") || !path || path.startsWith("/") || path.endsWith("/")) return null
  return path.replace(/^\.\//, "")
}

const GIT_GREP_VALUE_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "-A",
  "-B",
  "-C",
  "-m",
  "--max-count",
  "--max-depth",
  "--threads",
  "-O",
  "--open-files-in-pager",
  "--parent-basename",
])

function gitGrepTarget(args: readonly string[]): { query?: string; scope?: string } {
  let query: string | undefined
  const beforeSep: string[] = []
  const paths: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === "--") {
      paths.push(...args.slice(i + 1))
      break
    }
    if (arg === "-e" || arg === "--regexp") {
      const value = args[++i]
      if (query === undefined && value !== undefined) query = value
      continue
    }
    if (arg.startsWith("-e") && arg.length > 2) {
      if (query === undefined) query = arg.slice(2)
      continue
    }
    if (arg.startsWith("--regexp=")) {
      if (query === undefined) query = arg.slice("--regexp=".length)
      continue
    }
    if (GIT_GREP_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith("-")) continue
    if (query === undefined) query = arg
    else beforeSep.push(arg)
  }
  const scope = paths.at(-1) ?? (beforeSep.length > 0 ? beforeSep.at(-1) : undefined)
  return { ...(query !== undefined ? { query } : {}), ...(scope !== undefined ? { scope } : {}) }
}

const GIT_LS_FILES_REJECTED = new Set(["-s", "--stage", "-t", "-v", "--debug", "--eol", "-z"])

function gitListTarget(subcommand: "ls-files" | "ls-tree", args: readonly string[]): { ok: boolean; path?: string } {
  const dashDash = args.indexOf("--")
  const before = dashDash >= 0 ? args.slice(0, dashDash) : args
  const after = dashDash >= 0 ? args.slice(dashDash + 1) : []
  if (subcommand === "ls-files") {
    for (const arg of before) {
      if (GIT_LS_FILES_REJECTED.has(arg) || arg === "--format" || arg.startsWith("--format=")) {
        return { ok: false }
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && /[stvz]/.test(arg.slice(1))) {
        return { ok: false }
      }
    }
    const path = after[0] ?? before.find((arg) => !arg.startsWith("-"))
    return { ok: true, ...(path ? { path } : {}) }
  }
  let nameOnly = false
  const positional: string[] = []
  for (const arg of before) {
    if (arg === "--name-only") {
      nameOnly = true
      continue
    }
    if (arg === "-z" || arg === "--format" || arg.startsWith("--format=")) {
      return { ok: false }
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("z")) {
      return { ok: false }
    }
    if (arg.startsWith("-")) continue
    positional.push(arg)
  }
  if (!nameOnly) return { ok: false }
  const treeish = positional[0]
  const colon = treeish ? treeish.indexOf(":") : -1
  const path = after[0] ?? positional[1] ?? (colon >= 0 ? treeish!.slice(colon + 1) : undefined)
  return { ok: true, ...(path ? { path } : {}) }
}

/** A segment with leading wrapper commands (`time`, `nice`, `rtk`, `sudo`, `command`, `timeout`, `env`) removed. */
export function stripCommandWrappers(segment: string): string {
  const text = segment.trim()
  if (text.startsWith("&") && text[1] !== "&") return text
  let rest = text
  for (let pass = 0; pass < 8; pass += 1) {
    const offset = wrapperProgramOffset(rest)
    if (offset !== null) { rest = rest.slice(offset); continue }
    const spans = shellSpans(rest)
    const tokens = shellTokens(rest)
    const tool = executable(tokens[0] ?? "")
    const drop = (count: number) => {
      if (!spans) return false
      rest = count >= spans.length ? "" : rest.slice(spans[count]!.start)
      return true
    }
    if (tool === "rtk" || tool === "sudo") { if (!drop(1)) break; continue }
    if (tool === "command") {
      // A `-v`/`-V` lookup names itself; only the executing form is a wrapper.
      if (tokens[1] && /^-[pvV]*[vV][pvV]*$/.test(tokens[1])) break
      if (!drop(1)) break
      continue
    }
    if (tool === "timeout") {
      const count = tokens[1] && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[1]) ? 2 : 1
      if (!drop(count)) break
      continue
    }
    if (tool === "env") {
      let count = 1
      while (tokens[count] && (tokens[count]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[count]!))) count += 1
      if (!drop(count)) break
      continue
    }
    break
  }
  return rest
}

export function meaningfulCommandTokens(segment: string): string[] {
  // A PowerShell call operator leads the segment (`&"C:\tools\app.exe" run`):
  // the executable is the quoted path, unquoted by PowerShell's own rules.
  const text = segment.trim()
  if (text.startsWith("&") && text[1] !== "&") {
    const rest = text.slice(1).trimStart()
    const first = psFirstToken(rest)
    return first ? [first.value, ...shellTokens(first.rest)] : shellTokens(rest)
  }
  return shellTokens(stripCommandWrappers(text))
}

function positionalArgs(args: readonly string[]): string[] {
  const positional: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    // Redirections and here-doc markers are not operands; a bare operator
    // also consumes its target (`> out.txt`, `<< 'EOF'`).
    if (/^\d*(?:>>?|<<?-?|&>)$/.test(arg)) {
      i += 1
      continue
    }
    if (/^\d*(?:>>?|<<?-?|&>)/.test(arg)) continue
    if (arg.length > 0 && !arg.startsWith("-") && arg !== "--")
      positional.push(arg)
  }
  return positional
}

// Keep the chip, line counts and preview tied to the same redirect. A
// provider's command label stops at the first newline, before the body.
function shellWrite(input: JsonValue): { path: string; content: string } | null {
  for (const fields of inputRecords(input)) {
    const actions = fields.actions ?? fields.commandActions
    const value =
      COMMAND_INPUT_KEYS.map((key) => fields[key]).find((v) => v !== undefined && v !== null) ??
      (Array.isArray(actions) && actions.length === 1 ? asRecord(actions[0])?.command : null)
    const raw = Array.isArray(value) && value.every(part => typeof part === "string") ? value.join(" ") : value
    if (typeof raw !== "string" || !raw.includes("<<")) continue
    // Avoid tokenizing a whole source file to unwrap a plain cat command.
    // Spaces after the closing delimiter matter, even on the last line.
    const command = /^\s*(?:cd|pushd|cat)\b/.test(raw) ? raw : unwrapShellCommand(raw)
    const newline = command.indexOf("\n", command.indexOf("<<"))
    if (newline < 0) return null
    const segments = shellSegments(command.slice(0, newline))
    const header = segments.pop()
    if (!header || segments.some(part => !/^(?:cd|pushd)\s/.test(part) && !isLookupGuard(part))) return null
    const marker = /<<-?[ \t]*/.exec(header)
    if (!marker) return null
    const start = marker.index + marker[0].length
    const delimiter = heredocDelimiter(header, start)
    if (!delimiter) return null
    // Either order is legal: cat >file <<'END' or cat <<'END' >file.
    const redirect = header.slice(0, marker.index) + " " + header.slice(delimiter.end)
    const match = /^(?:\/(?:usr\/)?bin\/)?cat(?:\s+1|\s*)>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>()'"]+)\s*$/.exec(redirect)
    const path = match && shellSpans(match[1]!)?.[0]?.value
    if (!path || path === "/dev/null" || path.startsWith("&")) return null
    const body = command.slice(newline + 1).split(/\r?\n/)
    const strip = marker[0].startsWith("<<-")
    const close = body.findIndex(line => (strip ? line.replace(/^\t+/, "") : line) === delimiter.delimiter)
    // Another write could change the same file or describe a different one.
    if (close <= 0 || body.slice(close + 1).some(line => line.includes(">") && /\bcat\b/.test(line))) return null
    const content = body.slice(0, close).join("\n") + "\n"
    // Unquoted delimiters permit parameter, command and backslash expansion.
    if (!/['"\\]/.test(header.slice(start, delimiter.end)) && /[$\x60\\]/.test(content)) return null
    return { path, content: strip ? content.replace(/^\t+/gm, "") : content }
  }
  return null
}

export function shellWriteContent(input: JsonValue): string | null {
  return shellWrite(input)?.content ?? null
}

/** The file a command writes through `>`/`>>`, if any. */
function redirectTarget(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const match = /^\d*>>?(.*)$/.exec(args[i]!)
    if (!match) continue
    const target = match[1] || args[i + 1]
    if (target && target !== "/dev/null" && !target.startsWith("&")) return target
  }
  return undefined
}

/** The first `-g`/`--glob` file pattern in search args, with glob flags removed so their values are not operands. */
function searchGlob(args: readonly string[]): { glob?: string; rest: string[] } {
  const rest: string[] = []
  let glob: string | undefined
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    let value: string | undefined
    if (arg === "-g" || arg === "--glob") value = args[++i]
    else if (arg.startsWith("--glob=")) value = arg.slice("--glob=".length)
    else if (/^-g.+/.test(arg)) value = arg.slice(2)
    else { rest.push(arg); continue }
    const clean = value?.replace(/^(['"])(.*)\1$/, "$2")
    if (glob === undefined && clean && !clean.startsWith("!")) glob = clean
  }
  return { glob, rest }
}

function commandLine(rawCommand: string, complete: boolean): ToolActivityLine {
  const command = unwrapShellCommand(rawCommand)
  const segments = shellSegments(command)
  const meaningful = segments.filter((candidate) => {
    const tool = executable(meaningfulCommandTokens(candidate)[0] ?? "").replace(/\.exe$/, "")
    return !DIR_CHANGE_COMMANDS.has(tool) && !isLookupGuard(candidate)
  })
  const segment = meaningful[0] ?? command
  const tokens = meaningfulCommandTokens(segment)
  const tool = executable(tokens[0] ?? "").replace(/\.exe$/, "")
  const args = tokens.slice(1)
  const positional = positionalArgs(args)

  if (READ_COMMANDS.has(tool)) {
    // Other redirects have no known file body. Keep their terminal output.
    const written = tool === "cat" ? redirectTarget(args) : undefined
    if (written) return line("command", compactText(segment), complete)
    return readLine(compactPath(positional.at(-1)) || "a file", complete, positional.at(-1))
  }
  if (SEARCH_COMMANDS.has(tool)) {
    const { glob, rest } = searchGlob(args)
    const operands = positionalArgs(rest)
    const query = operands[0]
    const path = operands.length > 1 ? compactPath(operands.at(-1)) : glob ?? ""
    return line(
      "search",
      query && path
        ? `for ${query} in ${path}`
        : query
          ? `for ${query}`
          : path
            ? `in ${path}`
            : "",
      complete
    )
  }
  if (tool === "find" || tool === "fd") {
    const nameAt = args.findIndex((arg) => arg === "-name" || arg === "-iname")
    const query =
      nameAt >= 0 ? args[nameAt + 1] : tool === "fd" ? positional[0] : undefined
    const path =
      tool === "find" ? compactPath(positional[0]) : compactPath(positional[1])
    return line(
      "search",
      query && path
        ? `for ${query} in ${path}`
        : query
          ? `for ${query}`
          : path
            ? `in ${path}`
            : "",
      complete
    )
  }
  if (tool === "ls")
    return line(
      "list",
      compactPath(positional.at(-1)) || "current directory",
      complete
    )
  if (tool === "git" && meaningful.length === 1 && singleShellCommand(command) !== null) {
    const git = gitSubcommandArgs(tokens)
    switch (git?.subcommand) {
      case "status":
        return line(
          "read",
          "repository status",
          complete,
          true,
          complete ? "Checked" : "Checking"
        )
      case "diff":
        return line(
          "read",
          "changes",
          complete,
          true,
          complete ? "Reviewed" : "Reviewing"
        )
      case "log":
        return line("read", "Git history", complete)
      case "show": {
        const blob = gitShowBlobPath(git.args)
        if (blob) return readLine(compactPath(blob), complete, blob)
        return line("read", "Git history", complete)
      }
      case "grep": {
        const { query, scope } = gitGrepTarget(git.args)
        const path = compactPath(scope)
        return line(
          "search",
          query && path
            ? `for ${query} in ${path}`
            : query
              ? `for ${query}`
              : path
                ? `in ${path}`
                : "",
          complete
        )
      }
      case "ls-files":
      case "ls-tree": {
        const listed = gitListTarget(git.subcommand, git.args)
        if (listed.ok) return line("list", compactPath(listed.path) || "repository files", complete)
        break
      }
      default:
        break
    }
  }
  const detail = meaningful.length > 1
    ? stripWrapper(stripLeadingShellPrefixes(command)) || stripWrapper(segment) || rawCommand
    : stripWrapper(segment) || rawCommand
  return line("command", compactText(detail), complete)
}

function titleLine(
  title: string | undefined,
  complete: boolean
): ToolActivityLine | null {
  if (!title) return null
  const match =
    /^(reading|read|searching|searched|listing|listed|running|ran|editing|edited|writing|wrote|fetching|fetched|delegating|delegated|viewing|viewed)\b\s*(.*)$/i.exec(
      title
    )
  if (!match) return null
  const word = match[1]!.toLowerCase()
  const kind: ToolActivityKind = word.startsWith("read")
    ? "read"
    : word.startsWith("search")
      ? "search"
      : word.startsWith("list")
        ? "list"
        : word === "running" || word === "ran"
          ? "command"
          : word.startsWith("edit")
            ? "edit"
            : word === "writing" || word === "wrote"
              ? "write"
              : word.startsWith("fetch")
                ? "fetch"
                : word.startsWith("delegat")
                  ? "delegate"
                  : "image"
  const detail = match[2]?.trim() ?? ""
  if (kind === "read") {
    // A title may already say "image": keep the path, drop the repeat.
    const named = /^image\s+(.+)$/i.exec(detail)
    if (named && isImagePath(named[1])) return readLine(named[1]!, complete)
    return readLine(detail, complete)
  }
  if (kind === "image" && isImagePath(detail)) return readLine(detail, complete)
  return line(
    kind,
    detail,
    complete,
    kind !== "delegate" && kind !== "image"
  )
}

/** The paths an ACP request's `locations` name (`[{ path, line }]`), as its card input carries them. */
export function locationPaths(input: JsonValue): string[] {
  for (const record of inputRecords(input)) {
    const locations = record.locations
    if (!Array.isArray(locations)) continue
    const paths = locations
      .map((location) => asRecord(location))
      .map((location) => (location ? directString(location, "path") : undefined))
      .filter((path): path is string => !!path)
    if (paths.length > 0) return paths
  }
  return []
}

/** OMP puts a line window and mode on the read path. Keep the selector out of file links. */
export function readSelector(call: ToolCall) {
  if (call.name !== "read" || inputString(call.input, ["file_path", "filePath"])) return null
  const path = inputString(call.input, ["path"])
  if (!path || path.includes("://")) return null
  const match = /:(?:raw|img|(?:raw:)?(\d+(?:[-\u2013]\d*|\+\d+)?|-\d+)(?::raw)?)$/.exec(path)
  if (!match?.index) return null
  return { path: path.slice(0, match.index), start: match[1] ? parseInt(match[1], 10) : undefined }
}

/** OMP hashline headers name the file even when an edit failed before producing a result. */
function patchPaths(input: JsonValue): string[] {
  const text = inputText(input, ["input", "patch", "patchText", "patch_text"])
  if (!text) return []
  const paths = new Set<string>()
  const hashline = /^(?:\*\*\* Begin Patch\s+)?\[/.test(text)
  if (!hashline && !text.startsWith("*** ")) return []
  for (const line of text.split(/\r?\n/)) {
    const header = hashline ? /^\[(.+)\]\s*$/.exec(line) : /^\*\*\* (?:Add|Update|Delete|Edit) File:\s*(.+)$/.exec(line)
    if (!header) continue
    const raw = header[1]!.trim()
    const path = (hashline ? raw.replace(/#[\da-f]{4}$/i, "") : raw).replace(/^(["'])(.*)\1$/, "$2")
    if (path) paths.add(path)
  }
  return [...paths]
}

function changedPaths(input: JsonValue, edit = false): string[] {
  const paths = changedFilePaths(input)
  if (paths.length) return paths
  const locations = locationPaths(input)
  if (locations.length || !edit || inputString(input, EDIT_PATH_KEYS)) return locations
  return patchPaths(input)
}

const nativeActions: Record<string, [string, string]> = {
  html_preview: ["Previewing HTML", "Previewed HTML"],
  html_publish: ["Publishing visual", "Published visual"],
  workspace_diff: ["Checking workspace changes", "Checked workspace changes"],
  project_map: ["Reading project map", "Read project map"],
  list_terminals: ["Listing terminals", "Listed terminals"],
  read_terminal: ["Reading terminal output", "Read terminal output"],
  runtime_tasks: ["Checking background tasks", "Checked background tasks"],
  thread_context: ["Reading thread context", "Read thread context"],
  thread_read: ["Reading conversation", "Read conversation"],
  threads_search: ["Searching threads", "Searched threads"],
  thread_snooze: ["Updating thread reminder", "Updated thread reminder"],
  ask_user: ["Asking a question", "Asked a question"],
  pending_questions: ["Checking agent questions", "Checked agent questions"],
  answer_question: ["Responding to agent", "Responded to agent"],
  request_login: ["Requesting sign-in", "Requested sign-in"],
  request_secret: ["Requesting a secret", "Requested a secret"],
  request_permission: ["Requesting permission", "Requested permission"],
  request_pick: ["Requesting a selection", "Requested a selection"],
  schedule_propose: ["Proposing schedule", "Proposed schedule"],
  coordinator_propose_brief: ["Proposing project brief", "Proposed project brief"],
  coordinator_propose_settings: ["Proposing project settings", "Proposed project settings"],
  coordinator_propose_note_changes: ["Proposing note changes", "Proposed note changes"],
  git: ["Running Git", "Ran Git"],
  machines: ["Checking machines", "Checked machines"],
  project_add_to_machine: ["Requesting project setup", "Requested project setup"],
  computer_note: ["Saving an app note", "Saved an app note"],
  computer_apps: ["Checking windows", "Checked windows"],
  computer_observe: ["Reading app window", "Read app window"],
  computer_screenshot: ["Taking screenshot", "Took screenshot"],
  computer_help: ["Reading computer use help", "Read computer use help"],
  computer_act: ["Using computer", "Used computer"],
}

const projectMemoryActions: Record<string, [string, string]> = {
  search: ["Searching project memory", "Searched project memory"],
  read: ["Reading project memory", "Read project memory"],
  save: ["Saving to project memory", "Saved to project memory"],
}

/** Provider-agnostic, tense-aware activity for a tool call. */
export function toolLine(call: ToolCall, complete = true): ToolActivityLine {
  const name = call.name
  const tool = normalized(name)
  const leaf = leafToolName(name)
  const namespaced = name.includes("__") || name.startsWith("mcp:")
  const readableName = namespaced ? humanizeToolName(name) : ""
  const input = call.input

  const item = agentItemTool(name)
  if (item) return line("other", "", complete, false, agentItemLabel(item, input, null, complete, false))
  const orchestration = orchestrationTool(name)
  if (orchestration) return line("delegate", "", complete, false, orchestrationLabel(orchestration, complete, false))
  if (isPreviewOpenTool(name)) return line("other", "", complete, false, previewToolLabel(input, complete, false))
  if (browserTool(name)) return line("other", "", complete, false, browserToolLabel(call, null, complete))
  const native = nativeName(name)
  if (native === "read_file") return readLine(inputString(input, ["path"]) ?? "", complete)
  if (native === "list_files") return line("list", inputString(input, ["path"]) || ".", complete)
  if (native === "project_memory") {
    const action = inputString(input, ["action"]) ?? ""
    const [active, past] = Object.hasOwn(projectMemoryActions, action) ? projectMemoryActions[action]! : projectMemoryActions.read!
    return line("other", inputString(input, ["query", "title"]) || "", complete, false, complete ? past : active)
  }
  if (native && Object.hasOwn(nativeActions, native)) {
    const detail = inputString(input, ["title", "path", "section", "query", "app"]) || ""
    return line("other", detail, complete, false, nativeActions[native]![complete ? 1 : 0])
  }

  if (!WEB_SEARCH_TOOLS.has(tool) && (matchesTool(COMMAND_TOOLS, tool, leaf) || leaf === "execcommand")) {
    const write = shellWrite(input)
    if (write) return line("edit", compactPath(write.path), complete)
    const actions = commandActions(input)
    for (const action of actions) {
      const activity = commandActionLine(action, complete)
      if (activity) return activity
    }
    const actionCommand = actions.find((action) => action.command)?.command
    const command = actionCommand ?? inputString(input, COMMAND_INPUT_KEYS)
    if (command) return commandLine(command, complete)
    const title = inputString(input, ["title"])
    const titled = titleLine(title, complete)
    if (titled) return titled
    const target = title
      ?.replace(/^(?:run|execute|command|terminal)\b\s*:?[\s-]*/i, "")
      .trim()
    return line(
      "command",
      target && normalized(target) !== "terminal" ? target : "",
      complete
    )
  }
  if (tool === "swarm" || leaf === "swarm") {
    const action = (inputString(input, ["action"]) ?? "").toLowerCase()
    const name = inputString(input, ["name"])
    const title = inputString(input, ["title"])
    const model = inputString(input, ["model"])
    if (action === "add") {
      return line(
        "delegate",
        name ? (model ? `${name} (${model})` : name) : model ?? "a swarm worker",
        complete,
        false,
        complete ? "Added worker" : "Adding worker"
      )
    }
    if (action === "title") {
      return line(
        "other",
        title ?? "the swarm",
        complete,
        false,
        complete ? "Named swarm" : "Naming swarm"
      )
    }
    if (action === "status") {
      return line(
        "read",
        "swarm status",
        complete,
        false,
        complete ? "Checked" : "Checking"
      )
    }
    if (action === "models") {
      return line(
        "read",
        "swarm models",
        complete,
        false,
        complete ? "Checked" : "Checking"
      )
    }
    if (action === "model") {
      const target = name ? (model ? `${name} to ${model}` : name) : model ?? "swarm model"
      return line(
        "other",
        target,
        complete,
        false,
        complete ? "Switched model" : "Switching model"
      )
    }
    if (action === "kill") {
      return line(
        "other",
        name ?? "swarm worker",
        complete,
        false,
        complete ? "Stopped worker" : "Stopping worker"
      )
    }
    if (action === "channel") {
      return line(
        "other",
        name ? `#${name.replace(/^#/, "")}` : "swarm channel",
        complete,
        false,
        complete ? "Updated channel" : "Updating channel"
      )
    }
    return line("other", action || "board", complete, false, complete ? "Updated swarm" : "Updating swarm")
  }
  if (tool === "swarm_wait" || leaf === "swarmwait") {
    return line(
      "read",
      "swarm board",
      complete,
      false,
      complete ? "Waited on" : "Waiting on"
    )
  }
  if (tool === "post_message" || leaf === "postmessage") {
    const channel = inputString(input, ["channel"])
    const target = channel ? `#${channel.replace(/^#/, "")}` : "swarm board"
    return line(
      "other",
      target,
      complete,
      false,
      complete ? "Posted to" : "Posting to"
    )
  }
  if (tool === "read_board" || leaf === "readboard") {
    const channel = inputString(input, ["channel"])
    const target = channel ? `#${channel.replace(/^#/, "")}` : "swarm board"
    return line(
      "read",
      target,
      complete,
      false,
      complete ? "Read" : "Reading"
    )
  }
  if (matchesTool(READ_TOOLS, tool, leaf) || /^(?:read|getfile|viewfile)/.test(leaf)) {
    const path = inputString(input, ["file_path", "filePath", "path"]) ?? locationPaths(input)[0]
    const title = titleLine(inputString(input, ["title"]), complete)
    if (title?.image && !path) return title
    return readLine(compactPath(path) || title?.detail || readableName, complete, path)
  }
  if (tool === "delete" || /^(?:deletefile|removefile|unlink)/.test(leaf)) {
    const paths = changedPaths(input).map(compactPath)
    const detail =
      paths.length > 0
        ? paths.join(", ")
        : compactPath(inputString(input, ["file_path", "filePath", "path"])) || readableName
    return line("delete", detail, complete)
  }
  if (tool === "move" || tool === "rename" || /^(?:move|renamefile)/.test(leaf)) {
    const destination = inputString(input, [
      "destination",
      "dest",
      "target_path",
      "targetPath",
      "new_path",
      "newPath",
      "to",
    ])
    const source =
      inputString(input, ["file_path", "filePath", "path", "source", "from"]) ?? locationPaths(input)[0]
    const detail =
      source && destination
        ? `${compactPath(source)} → ${compactPath(destination)}`
        : compactPath(source ?? destination) || readableName
    return line("move", detail, complete)
  }
  if (
    matchesTool(WRITE_TOOLS, tool, leaf) ||
    (/^(?:write|createfile)/.test(leaf) &&
      !!(inputString(input, EDIT_PATH_KEYS) ?? locationPaths(input)[0]))
  ) {
    return line(
      "write",
      compactPath(inputString(input, EDIT_PATH_KEYS) ?? locationPaths(input)[0]) ||
        readableName,
      complete
    )
  }
  if (matchesTool(EDIT_TOOLS, tool, leaf) || /^(?:edit|updatefile|applypatch)/.test(leaf)) {
    const paths = changedPaths(input, true).map(compactPath)
    const detail =
      paths.length > 0
        ? paths.join(", ")
        : compactPath(inputString(input, EDIT_PATH_KEYS)) || readableName
    return line("edit", detail, complete)
  }
  if (matchesTool(SEARCH_TOOLS, tool, leaf) || /^(?:search|find)/.test(leaf)) {
    const query = inputString(input, ["pattern", "query"])
    const path = compactPath(inputString(input, ["path", "directory", "cwd"])) || inputString(input, ["glob", "include"]) || ""
    const context = name.toLowerCase().includes("github") ? "GitHub" : ""
    return line(
      "search",
      query && context
        ? `${context} for ${query}`
        : query && path
        ? `for ${query} in ${path}`
        : query
          ? `for ${query}`
          : path
            ? `in ${path}`
            : readableName,
      complete
    )
  }
  if (matchesTool(LIST_TOOLS, tool, leaf) || leaf.startsWith("list"))
    return line(
      "list",
      compactPath(inputString(input, ["path", "directory", "cwd"])) ||
        readableName ||
        "current directory",
      complete
    )
  if (WEB_SEARCH_TOOLS.has(tool)) {
    const query = inputQuery(input)
    return line(
      "search",
      query ? `the web for ${query}` : "the web",
      complete,
      false
    )
  }
  if (matchesTool(FETCH_TOOLS, tool, leaf))
    return line(
      "fetch",
      inputString(input, ["url", "uri", "query"]) ?? "",
      complete,
      false
    )
  if (matchesTool(DELEGATE_TOOLS, tool, leaf))
    return line(
      "delegate",
      inputString(input, ["description", "prompt", "title"]) ?? "",
      complete,
      false
    )
  if (matchesTool(PLAN_TOOLS, tool, leaf)) return line("plan", "", complete, false)
  if (matchesTool(IMAGE_VIEW_TOOLS, tool, leaf)) {
    const path =
      inputString(input, ["path", "file_path", "filePath"]) ??
      locationPaths(input)[0]
    if (path)
      return { ...readLine(compactPath(path), complete, path), image: true, verb: complete ? "Read image" : "Reading image" }
    const title = inputString(input, ["title"])
    if (title)
      return {
        verb: complete ? "Read image" : "Reading image",
        detail: isImagePath(title) ? compactPath(title) : title,
        mono: isImagePath(title),
        kind: "read",
        image: true,
      }
    return {
      verb: complete ? "Read" : "Reading",
      detail: "an image",
      mono: false,
      kind: "read",
      image: true,
    }
  }
  if (matchesTool(IMAGE_GENERATION_TOOLS, tool, leaf) || leaf === "imagegen")
    return line(
      "image",
      inputString(input, ["path", "file_path", "filePath", "title"]) ??
        "an image",
      complete,
      false
    )

  // A harness's own skill tool (Claude's `Skill { skill }`, OpenCode's `skill { name }`): name the skill it loads.
  if (["skill", "useskill", "loadskill"].some((value) => value === tool || value === leaf)) {
    const skill = inputString(input, ["skill", "skill_name", "skillName", "name"])
    if (skill) return line("other", skill, complete, false, complete ? "Used skill" : "Using skill")
  }
  const titled = titleLine(inputString(input, ["title"]), complete)
  if (titled) return titled
  const command = inputString(input, COMMAND_INPUT_KEYS)
  if (command) return commandLine(command, complete)
  const detail =
    inputString(input, ["title", "query", "path", "file_path", "filePath"]) ??
    ""
  const label = humanizeToolName(name)
  return line("other", namespaced && detail ? `${label} — ${compactText(detail)}` : detail || label, complete, !namespaced)
}

export type ToolVisualKind =
  | ToolActivityKind
  | "github"
  | "web"
  | "browser"
  | "mcp"
  | "skill"
  | "computer"
  | "note"
  | "task"
  | "message"

/** Pick a recognizable 16px glyph before falling back to the activity kind. */
export function toolVisualKind(
  call: ToolCall,
  activity: ToolActivityLine = toolLine(call)
): ToolVisualKind {
  const name = call.name.toLowerCase()
  const tool = normalized(call.name)
  const actions = commandActions(call.input)
  const rawCommand =
    actions.find((action) => action.command)?.command ??
    inputString(call.input, COMMAND_INPUT_KEYS)
  if (name.includes("github") || isGitCommand(rawCommand)) return "github"
  if (toolSurface(call)?.kind === "computer") return "computer"
  if (toolSurface(call)?.kind === "browser") return "browser"
  if (activity.image) return "image"
  const native = nativeName(name)
  if (native === "html_preview" || native === "html_publish" || native === "preview_open") return "web"
  if (native === "git") return "github"
  if (native === "read_file" || native === "list_files") return activity.kind
  const item = agentItemTool(call.name)
  if (item) return item.kind
  const orchestration = orchestrationTool(call.name)
  if (orchestration) return orchestration === "thread_send" ? "message" : "delegate"
  if (/browser|playwright|computer|cua[_:]/.test(name)) return "web"
  if (name === "web__run" || WEB_SEARCH_TOOLS.has(tool) || activity.kind === "fetch")
    return "web"
  if (name.startsWith("mcp__") || name.startsWith("mcp:")) return "mcp"
  const leaf = leafToolName(call.name)
  if ([tool, leaf].some((value) => value === "skill" || value === "useskill" || value === "loadskill"))
    return "skill"
  return activity.kind
}

function isGitCommand(command: string | undefined): boolean {
  if (!command) return false
  const unwrapped = unwrapShellCommand(command)
  for (const segment of shellSegments(unwrapped)) {
    const tool = executable(meaningfulCommandTokens(segment)[0] ?? "").replace(/\.exe$/, "")
    if (tool === "git" || tool === "gh") return true
    if (!DIR_CHANGE_COMMANDS.has(tool)) return false
  }
  return false
}

export interface ToolSummaryItem {
  call: ToolCall
  complete: boolean
  isError: boolean
}

export interface ToolCallSummary {
  label: string
  visual: ToolVisualKind
  entryCount: number
}

type SummaryCategory = "command" | "edit" | "read" | "imageRead" | "search" | "agent" | "computer" | "browser" | "item" | "itemWrite" | "tool"

/** By importance: what changed, what ran, then what was looked at. */
const SUMMARY_ORDER: readonly SummaryCategory[] = [
  "edit",
  "command",
  "read",
  "imageRead",
  "search",
  "agent",
  "computer",
  "browser",
  "item",
  "itemWrite",
  "tool",
]

/** Summarize a settled, contiguous tool run using distinct file counts. */
export function summarizeToolCalls(
  items: readonly ToolSummaryItem[]
): ToolCallSummary | null {
  if (
    items.length < 2 ||
    items.some((item) => !item.complete || item.isError)
  )
    return null
  return {
    label: joinSummaryPhrases(toolSummaryPhrases(items)),
    visual: toolVisualKind(items[0]!.call),
    entryCount: items.length,
  }
}

/**
 * "edited 2 files", "ran 3 commands", … for the given calls, in `SUMMARY_ORDER`, lower case. Reads and edits count
 * distinct files. Every call counts, whatever its state: callers pass the calls they want named (settled ones, say).
 */
export function toolSummaryPhrases(items: readonly ToolSummaryItem[]): string[] {
  const counts = new Map<SummaryCategory, number>()
  const fileKeys = new Map<SummaryCategory, Set<string>>()
  for (const item of items) {
    const activity = toolLine(item.call, true)
    const category = toolSurface(item.call)?.kind ?? agentItemCategory(item.call) ?? (orchestrationTool(item.call.name) ? "tool" : activity.image ? "imageRead" : summaryCategory(activity.kind))
    if (category === "read" || category === "imageRead" || category === "edit") {
      const keys = summaryFileKeys(item.call, activity)
      if (keys.length > 0) {
        const seen = fileKeys.get(category) ?? new Set<string>()
        keys.forEach((key) => seen.add(key))
        fileKeys.set(category, seen)
        continue
      }
    }
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  for (const [category, paths] of fileKeys)
    counts.set(category, (counts.get(category) ?? 0) + paths.size)

  return SUMMARY_ORDER.flatMap((category) => {
    const count = counts.get(category) ?? 0
    return count > 0 ? [summaryPhrase(category, count)] : []
  })
}

/** Koko notes and tasks: searches count with searches, the rest as items read or changed. */
function agentItemCategory(call: ToolCall): SummaryCategory | null {
  const tool = agentItemTool(call.name)
  if (!tool) return null
  if (tool.write) return "itemWrite"
  return tool.name === "notes_search" || tool.name === "tasks_list" ? "search" : "item"
}

function summaryCategory(kind: ToolActivityKind): SummaryCategory {
  switch (kind) {
    case "command":
      return "command"
    case "edit":
    case "write":
    case "delete":
    case "move":
      return "edit"
    case "read":
      return "read"
    case "search":
    case "list":
    case "fetch":
      return "search"
    case "delegate":
      return "agent"
    default:
      return "tool"
  }
}

function summaryFileKeys(
  call: ToolCall,
  activity: ToolActivityLine
): string[] {
  const changed = changedPaths(call.input, activity.kind === "edit")
  if (changed.length > 0) return changed
  const direct = inputString(call.input, EDIT_PATH_KEYS)
  if (direct) return [readSelector(call)?.path ?? direct]
  const detail = activity.detail.trim()
  if (!detail || detail === "a file" || detail === "an image") return []
  return detail.split(/,\s+/).filter(Boolean)
}

function summaryPhrase(category: SummaryCategory, count: number): string {
  const plural = (one: string, many = `${one}s`) => (count === 1 ? one : many)
  switch (category) {
    case "command":
      return `ran ${count} ${plural("command")}`
    case "edit":
      return `edited ${count} ${plural("file")}`
    case "read":
      return `read ${count} ${plural("file")}`
    case "imageRead":
      return `read ${count} ${plural("image")}`
    case "search":
      return `searched ${count} ${plural("time")}`
    case "agent":
      return `delegated ${count} ${plural("task")}`
    case "computer":
      return `used your computer ${count} ${plural("time")}`
    case "browser":
      return `used the browser ${count} ${plural("time")}`
    case "item":
      return `read ${count} ${plural("note or task", "notes and tasks")}`
    case "itemWrite":
      return `changed ${count} ${plural("note or task", "notes and tasks")}`
    case "tool":
      return `used ${count} ${plural("tool")}`
  }
}

/** "Edited 2 files · ran 3 commands": phrases joined with a middle dot, only the first letter lifted. */
export function joinSummaryPhrases(phrases: readonly string[]): string {
  if (phrases.length === 0) return "Used tools"
  const text = phrases.join(" · ")
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** What a call acted on, for a chip: the files it read or changed, the command it ran, or what it searched for. */
export type ToolTarget =
  | { kind: "files"; paths: string[] }
  | { kind: "command"; command: string }
  | { kind: "query"; query: string; scope?: string }

/** The target of a read, edit, write, delete, move, command or search; null when the call names none (the row keeps its label). */
export function toolTarget(call: ToolCall, activity: ToolActivityLine = toolLine(call)): ToolTarget | null {
  const input = call.input
  const write = activity.kind === "edit" ? shellWrite(input) : null
  if (write) return { kind: "files", paths: [write.path] }
  const actions = commandActions(input)
  const command = actions.find((action) => action.command)?.command ?? inputString(input, COMMAND_INPUT_KEYS)
  const operands = command ? commandOperands(command) : null
  switch (activity.kind) {
    case "read":
    case "edit":
    case "write":
    case "delete":
    case "move": {
      const changed = activity.kind === "edit" ? changedPaths(input, true) : changedFilePaths(input)
      if (changed.length > 0) return { kind: "files", paths: changed }
      const direct =
        inputString(input, [...EDIT_PATH_KEYS, "source", "from"]) ??
        locationPaths(input)[0] ??
        actions.find((action) => action.path && /read/i.test(action.type))?.path
      if (direct) return { kind: "files", paths: [readSelector(call)?.path ?? direct] }
      if (!operands) return null
      if (activity.kind === "read" && operands.tool === "git" && command && singleShellCommand(unwrapShellCommand(command)) !== null) {
        const git = gitSubcommandArgs([operands.tool, ...operands.args])
        const blob = git?.subcommand === "show" ? gitShowBlobPath(git.args) : null
        if (blob) return { kind: "files", paths: [blob] }
      }
      const path = operands.tool === "cat" ? (redirectTarget(operands.args) ?? operands.positional.at(-1)) : READ_COMMANDS.has(operands.tool) ? operands.positional.at(-1) : undefined
      return path ? { kind: "files", paths: [path] } : null
    }
    case "command": {
      if (!command) return null
      const unwrapped = unwrapShellCommand(command)
      let named = stripWrapper(unwrapped)
      if (named === unwrapped) {
        const join = firstAndJoin(unwrapped)
        const headTool = join ? executable(meaningfulCommandTokens(join.head.trim())[0] ?? "") : ""
        if (join && (headTool === "cd" || headTool === "pushd")) named = `${join.head.trim()} && ${stripWrapper(join.rest.trim())}`
      }
      return { kind: "command", command: compactText(named, 200) }
    }
    case "search": {
      const action = actions.find((candidate) => candidate.query)
      if (action?.query) return { kind: "query", query: action.query, ...(action.path ? { scope: action.path } : {}) }
      if (WEB_SEARCH_TOOLS.has(normalized(call.name))) {
        const query = inputQuery(input)
        return query ? { kind: "query", query, scope: "the web" } : null
      }
      const query = inputString(input, ["pattern", "query"])
      if (query) {
        const scope = inputString(input, ["path", "directory", "cwd"]) ?? inputString(input, ["glob", "include"])
        return { kind: "query", query, ...(scope ? { scope } : {}) }
      }
      if (!operands) return null
      if (operands.tool === "git" && command && singleShellCommand(unwrapShellCommand(command)) !== null) {
        const git = gitSubcommandArgs([operands.tool, ...operands.args])
        if (git?.subcommand === "grep") {
          const { query, scope } = gitGrepTarget(git.args)
          return query ? { kind: "query", query, ...(scope ? { scope } : {}) } : null
        }
      }
      const nameAt = operands.args.findIndex((arg) => arg === "-name" || arg === "-iname")
      if (SEARCH_COMMANDS.has(operands.tool)) {
        const { glob, rest } = searchGlob(operands.args)
        const found = positionalArgs(rest)
        const scope = found.length > 1 ? found.at(-1) : glob
        return found[0] ? { kind: "query", query: found[0], ...(scope ? { scope } : {}) } : null
      }
      const found = nameAt >= 0 ? operands.args[nameAt + 1] : operands.tool === "fd" ? operands.positional[0] : undefined
      return found ? { kind: "query", query: found } : null
    }
    default:
      return null
  }
}

/** The tool and operands of the first meaningful segment of a shell command (`cd` hops and lookup guards skipped). */
function commandOperands(rawCommand: string): { tool: string; args: string[]; positional: string[] } {
  const command = unwrapShellCommand(rawCommand)
  const segment = shellSegments(command).find((candidate) => {
    const tool = executable(meaningfulCommandTokens(candidate)[0] ?? "").replace(/\.exe$/, "")
    return !DIR_CHANGE_COMMANDS.has(tool) && !isLookupGuard(candidate)
  }) ?? command
  const tokens = meaningfulCommandTokens(segment)
  const args = tokens.slice(1)
  return { tool: executable(tokens[0] ?? "").replace(/\.exe$/, ""), args, positional: positionalArgs(args) }
}

/** `changes[].path` of a patch-style edit, uncompacted (a chip opens the file). */
function changedFilePaths(input: JsonValue): string[] {
  for (const record of inputRecords(input)) {
    if (!Array.isArray(record.changes)) continue
    const paths = record.changes
      .map((change) => asRecord(change))
      .map((change) => (change ? (directString(change, "path") ?? directString(change, "file_path") ?? directString(change, "filePath")) : undefined))
      .filter((path): path is string => !!path)
    if (paths.length > 0) return paths
  }
  return []
}

/** ACP reports a single patch. Codex fileChange results carry one diff per path, often starting at @@. */
export function toolOutputDiff(output: unknown): string | null {
  const result = asRecord(output)
  if (!result) return null
  if (typeof result.diff === "string" && result.diff.trim()) return result.diff
  if (result.status !== "completed") return null
  return changeDiff(result.changes)
}

/** Codex gives updates as patches, but additions and deletions can be bare file text. */
export function changeDiff(changes: unknown): string | null {
  if (!Array.isArray(changes)) return null

  const patches: string[] = []
  for (const change of changes) {
    const entry = asRecord(change)
    // Keep the original result visible if a file would be lost from the preview.
    if (!entry) return null
    const file = entry.path ?? entry.file_path ?? entry.filePath
    if (typeof file !== "string" || !file.trim()) return null
    const kind = asRecord(entry.kind)
    const sign = kind?.type === "add" ? "+" : kind?.type === "delete" ? "-" : ""
    const reported = entry.diff ?? entry.unified_diff ?? entry.patch
    const diff = reported ?? (sign ? entry.content : null)
    if (typeof diff !== "string") return null
    const move = kind?.move_path ?? kind?.movePath
    const path = typeof move === "string" && move ? `${file} → ${move}` : file
    let patch = diff.replace(/\r\n/g, "\n").replace(/\n$/, "")
    if (sign && diff && (reported == null || !/^(?:diff --git |--- .*\n\+\+\+ |@@ )/.test(patch))) {
      // A content field is literal, even when every line begins with + or -.
      const rows = patch.split("\n")
      if (reported == null || !rows.every(row => row.startsWith(sign))) patch = rows.map(row => sign + row).join("\n")
    }
    const label = kind?.type === "add" ? " (new)" : kind?.type === "delete" ? " (deleted)" : ""
    patches.push(patch.startsWith("diff --git ") ? patch : `diff ${path}${label}\n${patch}`)
  }
  return patches.join("\n") || null
}

/** The connector consent an approval carries, when it is one (`connectorApproval`). */
export interface ApprovalHeadlineConnector {
  connector: string
  app: string | null
}

/** Distinct files an approval's input names, for the headline count. A move's destination is not a second file. */
function approvalFileCount(call: ToolCall, kind: ToolActivityKind): number {
  const paths = new Set<string>([...changedFilePaths(call.input), ...locationPaths(call.input)])
  for (const record of inputRecords(call.input)) {
    for (const key of ["files", "paths"] as const) {
      if (!Array.isArray(record[key])) continue
      for (const entry of record[key]) {
        const path = typeof entry === "string" ? entry : directString(asRecord(entry) ?? {}, "path")
        if (path) paths.add(path)
      }
    }
    for (const key of ["patch", "input"] as const) {
      const text = record[key]
      if (typeof text !== "string") continue
      for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete|Edit) File:\s*(.+)$/gm)) paths.add(match[1]!.trim())
    }
  }
  if (paths.size === 0) {
    const single =
      kind === "move"
        ? inputString(call.input, ["file_path", "filePath", "path", "source", "from"])
        : inputString(call.input, ["file_path", "filePath", "path"])
    if (single) paths.add(single)
  }
  return paths.size
}

/**
 * The question an approval card asks in its headline, from the tool kind and
 * file count: "Run a command?", "Edit 3 files?", "Create a file?". Wording
 * never understates the action: a shell call stays a command however benign
 * its first word looks, an approval that also grants a write root or network
 * access keeps the generic headline, and unknown kinds do too.
 */
export function approvalHeadline(call: ToolCall, connector?: ApprovalHeadlineConnector | null): string {
  if (connector) {
    const name = connector.connector.trim() || "This tool"
    const who = name.toLowerCase() === "this tool" ? "this tool" : name
    const app = connector.app?.trim()
    return app ? `Allow ${who} to use ${app}?` : `Allow ${who}?`
  }
  const browser = browserConsent({ tool_name: call.name, input: call.input })
  if (browser) return browserConsentCopy(browser).title
  const tool = normalized(call.name)
  const leaf = leafToolName(call.name)
  if (tool === "exitplanmode") return "Start implementing this plan?"
  const records = inputRecords(call.input)
  // A grant riding along (a session write root, a network host) is more than
  // the one action a specific headline would name; the body carries it.
  if (records.some((record) => directString(record, "grant_root") || directString(asRecord(record.network) ?? {}, "host")))
    return "Approval needed"
  const isCommand =
    matchesTool(COMMAND_TOOLS, tool, leaf) ||
    leaf === "execcommand" ||
    records.some((record) => directString(record, "command") || directString(record, "cmd"))
  if (isCommand) return "Run a command?"
  // A permission grant names a class of action, not one call, so it reads plural.
  const permission = inputString(call.input, ["permission"])?.toLowerCase()
  if (permission) {
    switch (permission) {
      case "bash":
        return "Run commands?"
      case "edit":
        return "Edit files?"
      case "write":
        return "Write files?"
      case "read":
        return "Read files?"
      case "webfetch":
        return "Open a web page?"
      case "task":
        return "Start another agent?"
      case "external_directory":
        return "Allow access outside the workspace?"
      default:
        return "Approval needed"
    }
  }
  if (matchesTool(IMAGE_VIEW_TOOLS, tool, leaf)) return "View an image?"
  const activity = toolLine(call, false)
  const files = (verb: string) => {
    const count = approvalFileCount(call, activity.kind)
    return count > 1 ? `${verb} ${count} files?` : count === 1 ? `${verb} a file?` : `${verb} files?`
  }
  switch (activity.kind) {
    case "command":
      return "Run a command?"
    case "edit":
      return files("Edit")
    case "write":
      return files("Create")
    case "read":
      return files("Read")
    case "delete":
      return files("Delete")
    case "move":
      return files("Move")
    case "search":
      if (matchesTool(WEB_SEARCH_TOOLS, tool, leaf) || activity.detail.startsWith("the web")) return "Search the web?"
      return call.name.toLowerCase().includes("github") ? "Search GitHub?" : "Search your files?"
    case "list":
      return "List files?"
    case "fetch":
      return "Open a web page?"
    case "delegate":
      return isAgentLaunchTool(call) ? "Start another agent?" : "Approval needed"
    case "plan":
      return "Update the plan?"
    case "image":
      return isImageGenerationTool(call) ? "Create an image?" : "View an image?"
    case "other":
      return "Approval needed"
  }
}
