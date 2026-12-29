import type { JsonValue, ToolCall } from "./types.ts"
import type { ToolPreview } from "./toolPreviewTypes.ts"
import { imageSafeOutput, imageSafeValue } from "./responseImages.ts"
import { COMMAND_INPUT_KEYS, readSelector, toolLine, toolTarget, runtimeActivityPrompt, runtimeActivityResult, unwrapShellCommand } from "./toolActivity.ts"
import { commandPreview } from "./commandPreview.ts"
import { nativePreview } from "./nativeToolPreview.ts"
import { dynamicResult, nativeName, nativeResult } from "./nativeToolResult.ts"
import { stripAnsi } from "./terminalText.ts"

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const string = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined)
const safeText = (s: string) => s.replace(/data:image\/[^\s"']+/gi, "[Image shown above]")

/** Raw output remains available without embedding image bytes. */
export function rawToolOutput(output: JsonValue | null, stream: string): string {
  // Serialized image blocks bypass JSON.stringify's image replacer.
  const items = Array.isArray(output) ? output : record(output)?.contentItems
  if (Array.isArray(items) && items.some(item => typeof item?.text === "string" && item.text.includes("_koko_content"))) {
    const safe = items.map(item => {
      const result = dynamicResult([item])
      return Array.isArray(record(result)?.content) ? { ...item, text: JSON.stringify(result, imageSafeValue) } : item
    })
    output = Array.isArray(output) ? safe : { ...record(output), contentItems: safe }
  }
  const value = output == null ? "" : safeText(typeof output === "string" ? output : JSON.stringify(output, imageSafeValue, 2))
  const safeStream = safeText(stream)
  return value && safeStream && value !== safeStream && !value.includes(safeStream)
    ? `${value}\n${safeStream}`
    : value || safeStream
}

function parsed(value: unknown): unknown {
  if (typeof value !== "string" || !/^[\s]*[\[{]/.test(value) || value.length > 1_000_000) return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function textOf(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value == null) return undefined
  // File contents and terminal output may themselves be JSON. Preserve their source.
  if (typeof value === "string") return value
  if (Array.isArray(value))
    return (
      value
        .map((v) => textOf(v, depth + 1))
        .filter(Boolean)
        .join("\n") || undefined
    )
  const r = record(value)
  if (!r || r.type === "image" || r.type === "imageGeneration") return undefined
  const stdout = string(r.stdout),
    stderr = string(r.stderr)
  if (stdout || stderr) return [stdout, stderr].filter(Boolean).join("\n")
  for (const key of [
    "aggregated_output",
    "aggregatedOutput",
    "structuredContent",
    "output",
    "content",
    "text",
    "result",
    "value",
    "raw",
    "message",
    "error",
  ]) {
    const text = textOf(r[key], depth + 1)
    if (text) return text
  }
  return undefined
}

function field(value: unknown, keys: string[], depth = 0): unknown {
  if (depth > 7) return undefined
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 200)) {
      const found = field(item, keys, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  const r = record(value)
  if (!r) return undefined
  for (const key of keys) if (r[key] !== undefined && r[key] !== null) return r[key]
  for (const key of [
    "raw",
    "raw_input",
    "input",
    "arguments",
    "args",
    "params",
    "item",
    "data",
    "result",
    "value",
    "structuredContent",
    "content",
    "output",
    "error",
    "metadata",
    "details",
    "structured",
  ]) {
    const found = field(r[key], keys, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** Only assign line numbers to literal, contiguous PowerShell reads. */
function powershellRead(command: string, text: string): ToolPreview | null {
  const match = /^Get-Content\s+(?:-(?:LiteralPath|Path)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s|;]+))(?:\s+-TotalCount\s+\d+)?(?:\s*\|\s*Select-Object((?:\s+-(?:First|Skip)\s+\d+)+))?$/i.exec(command)
  if (!match) return null
  const path = match[1] ?? match[2] ?? match[3]!
  if (/[$*?\x60,]/.test(path) || path.startsWith("-")) return null
  const skipped = /-Skip\s+(\d+)/i.exec(match[4] ?? "")
  return { kind: "read", path, startLine: Number(skipped?.[1] ?? 0) + 1, text }
}

const COMMAND_ENVELOPE = /^Command exited with code (\d+)\.(?:\r?\n\r?\nCommand output:\r?\n([\s\S]*)|\r?\n?)$/

function unwrapCommandEnvelope(text: string): { text: string; exitCode?: number } {
  const match = COMMAND_ENVELOPE.exec(text)
  if (!match) return { text }
  return { text: match[2] ?? "", exitCode: Number(match[1]) }
}

export function toolPreview(
  call: ToolCall,
  output: JsonValue | null,
  stream: string,
  isError: boolean,
  complete: boolean,
): ToolPreview {
  const native = complete && nativePreview(call, output, isError)
  if (native) return native
  output = nativeName(call.name) ? nativeResult(output) : dynamicResult(output)
  const activity = toolLine(call, complete)
  const target = toolTarget(call, activity)
  const rawCommand =
    field(call.input, [...COMMAND_INPUT_KEYS]) ??
    field(field(call.input, ["actions", "commandActions"]), ["command", "cmd"])
  const command =
    typeof rawCommand === "string"
      ? rawCommand
      : Array.isArray(rawCommand) && rawCommand.every((v) => typeof v === "string")
        ? rawCommand.join(" ")
        : ""
  const rawText = safeText(textOf(output) || stream || "")
  const envelope = command ? unwrapCommandEnvelope(rawText) : null
  const text = envelope ? envelope.text : rawText
  const reportedExit = field(output, ["exitCode", "exit_code", "exit_status"])
  const exitCode = typeof reportedExit === "number" ? reportedExit : envelope?.exitCode
  const failed = isError || (typeof exitCode === "number" && exitCode !== 0)
  if (command && complete) {
    const unwrapped = unwrapShellCommand(command)
    const read = !failed && text && powershellRead(unwrapped, text)
    if (read) return read
    const specialized = commandPreview(unwrapped, text, output)
    if (specialized && (!failed || (specialized.kind === "tests" && specialized.failed))) return specialized
  }
  const durationMs = field(output, ["durationMs", "duration_ms"])
  const terminal = () => ({
    kind: "command" as const,
    command,
    text,
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    ...(typeof durationMs === "number" ? { durationMs } : {}),
  })
  if (failed && command) return terminal()
  if (isError) {
    const message = string(field(output, ["message"])) || string(field(output, ["error"])) || text || "Tool failed"
    const location = string(field(output, ["location", "path", "file_path"]))
    const detail = string(field(output, ["stack", "detail", "details"])) || (text && text !== message ? text : undefined)
    return { kind: "error", message, ...(location ? { location } : {}), ...(detail ? { detail } : {}) }
  }
  if (activity.kind === "delegate") {
    const task = runtimeActivityPrompt(call) || call.name
    const status = string(field(output, ["status", "state"])) || (complete ? "completed" : "running")
    const result = runtimeActivityResult(output, stream) || undefined
    const usageValue = field(output, ["usage"])
    const usage =
      typeof usageValue === "string" ? usageValue : usageValue ? JSON.stringify(usageValue, imageSafeValue) : undefined
    const progress = string(field(output, ["progress"]))
    return {
      kind: "agent",
      task,
      status,
      ...(result ? { result: safeText(result) } : {}),
      ...(usage ? { usage } : {}),
      ...(progress ? { progress } : {}),
    }
  }
  const plain = command ? stripAnsi(text) : text
  const gitErrorOrTree = !!command && /^(?:(?:fatal|error):|tree\s+[^\n]+\r?\n\r?\n)/i.test(plain.trimStart())
  if (activity.kind === "read" && !gitErrorOrTree && target?.kind === "files" && target.paths.length === 1 && text) {
    const start = field(call.input, ["offset", "start_line", "startLine"]) ?? readSelector(call)?.start
    const lines = text.split(/\r?\n/),
      first = /^\s*(\d+)→/.exec(lines[0] ?? "")
    const numbered = first && lines.every((line) => !line || /^\s*\d+→/.test(line))
    return {
      kind: "read",
      path: target.paths[0]!,
      startLine: numbered ? Number(first[1]) : typeof start === "number" && start > 0 ? start : 1,
      text: numbered ? lines.map((line) => line.replace(/^\s*\d+→/, "")).join("\n") : text,
    }
  }
  if (activity.kind === "search" && !gitErrorOrTree && plain && plain.length < 200_000) {
    const groups = new Map<string, { line?: number; text: string }[]>()
    for (const line of plain.split(/\r?\n/)) {
      const match = /^(.*?):(\d+):\s?(.*)$/.exec(line)
      if (!match) {
        if (line.trim()) {
          groups.clear()
          break
        } else continue
      }
      const path = match[1]!,
        matches = groups.get(path) || []
      matches.push({ line: Number(match[2]), text: match[3]! })
      groups.set(path, matches)
    }
    if (groups.size) return { kind: "search", groups: [...groups].map(([path, matches]) => ({ path, matches })) }
  }
  if (activity.kind === "list" && !gitErrorOrTree && plain && plain.length < 200_000) {
    const lines = plain.split(/\r?\n/).filter(Boolean)
    if (lines.length && lines.every((line) => !/^\s|\t|^[d-][rwx-]{9}\s|^total \d+$/.test(line)))
      return {
        kind: "list",
        entries: lines.map((path) => ({ path: path.replace(/[\\/]$/, ""), directory: /[\\/]$/.test(path) })),
      }
  }
  if (command) return terminal()
  const structured = parsed(field(output, ["structuredContent", "structured_content"]) ?? text)
  const results = field(structured, ["results"]) ?? field(output, ["results"])
  if (Array.isArray(results)) {
    const entries = results
      .map(record)
      .filter((r): r is Record<string, unknown> => !!r && typeof r.url === "string" && /^https?:\/\//i.test(r.url))
      .map((r) => ({
        url: r.url as string,
        title: string(r.title) || (r.url as string),
        ...(string(r.snippet) ? { snippet: string(r.snippet) } : {}),
      }))
    if (entries.length && entries.length === results.length) return { kind: "web", results: entries }
  }
  if (/web.?fetch/i.test(call.name)) {
    const url = string(field(call.input, ["url"])) || string(field(output, ["url"]))
    if (url && /^https?:\/\//i.test(url))
      return {
        kind: "web",
        results: [{ url, title: string(field(output, ["title"])) || url, ...(text ? { snippet: text } : {}) }],
      }
  }
  // The transcript tries a diff first. When only edit metadata remains,
  // keep it behind View raw instead of presenting a JSON tree as the edit.
  if (complete && (activity.kind === "edit" || activity.kind === "write")) {
    if (text.trim() && typeof structured !== "object") return { kind: "text", text }
    return { kind: "text", text: "No line diff is available for this edit." }
  }
  if (structured && typeof structured === "object") return { kind: "json", value: imageSafeOutput(structured) as JsonValue }
  if (output !== null && typeof output === "object") {
    const r = record(output)
    if (r && (r.content !== undefined || r.output !== undefined || r.result !== undefined || r.text !== undefined) && text)
      return { kind: "text", text }
    return { kind: "json", value: imageSafeOutput(output) as JsonValue }
  }
  return { kind: "text", text: text || rawToolOutput(output, stream) }
}
