import { asRecord, changeDiff, EDIT_PATH_KEYS, inputRecords, shellWriteContent, toolLine, toolOutputDiff } from "./toolActivity.ts"
import type { JsonValue, ToolCall } from "./types.ts"
import { array, record, string } from "./userInput.ts"

type Fields = Record<string, unknown>

function lines(text: string): string[] {
  return text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : []
}

// Without a provider patch, show the replaced span. Drop unchanged edges so a
// whole-file snapshot doesn't bury the edit below the preview's line limit.
function replacement(before: string, after: string): string | null {
  const a = lines(before), b = lines(after)
  let start = 0
  while (start < a.length && a[start] === b[start]) start++
  while (a.length > start && b.length > start && a.at(-1) === b.at(-1)) {
    a.pop()
    b.pop()
  }
  return [...a.slice(start).map(line => "-" + line), ...b.slice(start).map(line => "+" + line)].join("\n") || null
}

function replacedText(edit: Fields): [before: string, after: string] | null {
  const before = edit.old_string ?? edit.oldString ?? edit.oldText ?? edit.old_str ?? edit.TargetContent ?? edit.target_content ?? edit.Target
  const after = edit.new_string ?? edit.newString ?? edit.newText ?? edit.new_str ?? edit.ReplacementContent ?? edit.replacement_content ?? edit.Replacement
  return typeof before === "string" && typeof after === "string" ? [before, after] : null
}

function snippet(edit: Fields): string | null {
  const text = replacedText(edit)
  return text && replacement(...text)
}

function editList(fields: Fields): unknown[] {
  return array(fields.edits ?? fields.Edits ?? fields.ReplacementChunks ?? fields.replacement_chunks)
}

function writtenText(fields: Fields): unknown {
  return fields.content ?? fields.CodeContent ?? fields.code_content ?? fields.Content ?? fields.fileText
}

// A preview rebuilt from the call arguments is only trustworthy for one
// file (#302): a multi-file patch or a replace-all edit cannot be checked
// against the result, so those keep the original detail view. A diff the
// provider reported in its result is not rebuilt and stays as reported.
function patchFileCount(patch: string): number {
  const named = patch.match(/^\*\*\* (?:Add|Update|Edit|Delete) File:/gm)?.length ?? 0
  if (named) return named
  const git = patch.match(/^diff --git /gm)?.length ?? 0
  if (git) return git
  return patch.match(/^--- .*\n\+\+\+ /gm)?.length ?? 0
}

function replaceAll(fields: Fields): boolean {
  return fields.replace_all === true || fields.replaceAll === true || fields.ReplaceAll === true
}

function patchText(fields: Fields): string | null {
  for (const value of [fields.patchText, fields.patch_text, fields.patch, fields.diff, fields.input]) {
    // OMP instructions identify ranges but omit the lines they replaced.
    if (typeof value !== "string" || /^(?:@@:|(?:\*\*\* Begin Patch\s+)?\[)/.test(value)) continue
    if (/^(?:\*\*\* Begin Patch|diff --git |@@|[-+])/m.test(value)) return value
  }
  return null
}

// Both surfaces must stop at the same outermost edit. A nested copy must
// never bypass a replace-all or multi-file guard on the enclosing call.
function editInput(input: JsonValue, write: boolean): Fields | undefined {
  return inputRecords(input).find(fields =>
    replaceAll(fields) || Array.isArray(fields.changes) || editList(fields).length ||
    replacedText(fields) || (write && typeof writtenText(fields) === "string") ||
    patchText(fields) || /^(?:@@:|(?:\*\*\* Begin Patch\s+)?\[)/.test(string(fields.input)))
}

function inputPatch(fields: Fields, write: boolean): string | null {
  if (replaceAll(fields)) return null
  if (Array.isArray(fields.changes)) return fields.changes.length === 1 ? changeDiff(fields.changes) : null
  const patch = patchText(fields)
  if (patch) return patchFileCount(patch) > 1 ? null : patch
  const edits = editList(fields)
  if (edits.length) {
    const paths = new Set<string>()
    for (const edit of edits) {
      const editFields = record(edit)
      if (replaceAll(editFields)) return null
      const path = EDIT_PATH_KEYS.map(key => string(editFields[key])).find(Boolean)
      if (path) paths.add(path)
    }
    if (paths.size > 1) return null
    const parts = edits.map(edit => snippet(record(edit)))
    return parts.every(Boolean) ? parts.join("\n@@\n") : null
  }
  const content = writtenText(fields)
  return write && typeof content === "string" ? replacement("", content) : snippet(fields)
}

// Claude Code's tool_use_result contains jsdiff hunks, including the actual
// locations of repeated replacements that cannot be inferred from the input.
function structuredPatch(value: unknown): string | null {
  const hunks: string[] = []
  for (const item of array(value)) {
    const { oldStart, oldLines, newStart, newLines, lines } = record(item)
    if (!Array.isArray(lines) || !lines.length || !lines.every(line => typeof line === "string")) return null
    const header = [oldStart, oldLines, newStart, newLines].every(Number.isInteger)
      ? `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@` : "@@"
    hunks.push(header + "\n" + lines.join("\n"))
  }
  return hunks.join("\n") || null
}

function filePatch(file: Fields): string | null {
  const diff = string(file.diff) || string(file.patch) || string(file.diffString)
  if (diff.trim()) return diff
  if (file.op === "delete" && typeof file.oldText === "string") return replacement(file.oldText, "")
  if (file.op === "create" && typeof file.newText === "string") return replacement("", file.newText)
  if (typeof file.new === "string") return replacement(string(file.old), file.new)
  if (typeof file.before === "string" && typeof file.after === "string") return replacement(file.before, file.after)
  return snippet(file)
}

// OMP's aggregate diff loses file boundaries. Prefer per-file results, as
// with Cursor ACP snapshots and OpenCode's patch metadata.
function filePatches(files: unknown[]): string | null {
  const patches: string[] = []
  for (const value of files) {
    const file = record(value)
    const patch = filePatch(file)
    if (!patch) return null
    const path = string(file.path) || string(file.filePath) || string(file.file)
    const source = string(file.sourcePath)
    const title = source ? `${source} → ${path}` : path
    patches.push(title && !patch.startsWith("diff --git ") ? `diff ${title}\n${patch}` : patch)
  }
  return patches.join("\n") || null
}

/** The diff a result reports, in any provider's shape. */
function resultDiff(result: Fields): string | null {
  const details = record(result.details)
  const metadata = record(result.metadata)
  const structured = record(result.structured)
  return structuredPatch(structured.structuredPatch ?? result.structuredPatch)
    ?? filePatches(array(details.perFileResults))
    ?? filePatch(details)
    ?? filePatches(array(metadata.files))
    ?? filePatch(metadata)
    ?? filePatch(record(metadata.filediff))
    ?? filePatches(array(result.diffs))
    ?? filePatch(record(result.value))
    ?? filePatch(record(result.success))
    ?? filePatch(asRecord(result.raw) ?? {})
    ?? filePatch(record(result.structuredContent))
    ?? filePatch(structured)
    ?? filePatch(result)
}

function failed(result: Fields): boolean {
  return result.isError === true || result.is_error === true || result.success === false ||
    ["failed", "declined", "error", "cancelled", "canceled", "rejected"].includes(string(result.status)) ||
    [result.exit_code, result.exitCode, result.exit_status].some(code => typeof code === "number" && code !== 0)
}

/** A successful tool's reported diff wins over a preview reconstructed from its arguments. */
export function toolDiff(kind: string, input: JsonValue, output: JsonValue | null): string | null {
  const result = asRecord(output) ?? {}
  if (result.truncated === true || failed(result)) return null
  const reported = toolOutputDiff(result)
  if (reported) return reported
  if (kind !== "edit" && kind !== "write" && kind !== "delete" && kind !== "move") return null

  const patch = resultDiff(result)
  if (patch) return patch
  // Never fill gaps in an incomplete result with a proposed edit.
  if (Array.isArray(result.changes)) return null
  const fields = editInput(input, kind === "write")
  if (fields) return inputPatch(fields, kind === "write")
  return kind === "edit" ? replacement("", shellWriteContent(input) ?? "") : null
}

export type LineCounts = { additions: number; deletions: number }

function sum(counts: LineCounts[]): LineCounts {
  return counts.reduce((total, one) => ({ additions: total.additions + one.additions, deletions: total.deletions + one.deletions }), { additions: 0, deletions: 0 })
}

/** Lines both sides keep are neither added nor removed: unchanged edges, then a longest common subsequence. */
function replacedCounts(a: readonly string[], b: readonly string[]): LineCounts {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const kept = start + end + sharedLines(a.slice(start, a.length - end), b.slice(start, b.length - end))
  return { additions: b.length - kept, deletions: a.length - kept }
}

/** Lines two texts keep in common (longest common subsequence); 0 past 250,000 comparisons, so a huge edit counts whole. */
function sharedLines(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0 || a.length * b.length > 250_000) return 0
  let previous = new Array<number>(b.length + 1).fill(0)
  for (const line of a) {
    const row = new Array<number>(b.length + 1).fill(0)
    for (let j = 0; j < b.length; j++) row[j + 1] = line === b[j] ? previous[j]! + 1 : Math.max(previous[j + 1]!, row[j]!)
    previous = row
  }
  return previous[b.length]!
}

// Some providers report a replaced span whole (every old line, then every new
// line), so each run of removed and added lines is compared, not just tallied.
function diffCounts(diff: string): LineCounts {
  const rows = lines(diff), runs: LineCounts[] = []
  let removed: string[] = [], added: string[] = []
  const flush = () => {
    if (removed.length || added.length) runs.push(replacedCounts(removed, added))
    removed = []
    added = []
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    // A file header, not a removed "-- " line and an added "++ " one.
    if (row.startsWith("--- ") && rows[i + 1]?.startsWith("+++ ") && rows[i + 2]?.startsWith("@@")) {
      flush()
      i++
    } else if (row.startsWith("-")) {
      if (added.length) flush()
      removed.push(row.slice(1))
    } else if (row.startsWith("+")) added.push(row.slice(1))
    else flush()
  }
  flush()
  return sum(runs)
}

// OMP names the lines it replaces (`PUT 3.=5:`), inserts at (`PUT >3:`) or
// cuts (`CUT 3.=5`), then lists only the new ones. Null when an operation
// doesn't say how many lines it covers: a whole block, a paste, a file removal.
function hashlineCounts(text: string): LineCounts | null {
  let additions = 0, deletions = 0
  for (const row of lines(text)) {
    if (row.startsWith("+")) additions++
    else if (/^(?:PUT|CUT|REM)\b/.test(row)) {
      const range = /^(?:PUT (\d+)\.=(\d+):|CUT (\d+)\.=(\d+)(?: @\S+)?)\s*$/.exec(row)
      if (range) deletions += Number(range[2] ?? range[4]) - Number(range[1] ?? range[3]) + 1
      else if (!/^PUT [<>](?:\d+|\$):\s*$/.test(row)) return null
    }
  }
  return additions || deletions ? { additions, deletions } : null
}

function inputCounts(fields: Fields, write: boolean): LineCounts | null {
  if (replaceAll(fields)) return null
  if (Array.isArray(fields.changes)) {
    const changes = changeDiff(fields.changes)
    return changes ? diffCounts(changes) : null
  }
  const input = string(fields.input)
  if (/^(?:\*\*\* Begin Patch\s+)?\[/.test(input)) return hashlineCounts(input)
  const patch = patchText(fields)
  if (patch) return diffCounts(patch)
  const edits = editList(fields).map(record)
  // How many matches a replace-all changed is only known from its result.
  if (edits.some(replaceAll)) return null
  if (edits.length) {
    const texts = edits.map(replacedText)
    return texts.every(text => text !== null) ? sum(texts.map(([before, after]) => replacedCounts(lines(before), lines(after)))) : null
  }
  const content = writtenText(fields)
  if (write && typeof content === "string") return { additions: lines(content).length, deletions: 0 }
  const text = replacedText(fields)
  return text && replacedCounts(lines(text[0]), lines(text[1]))
}

/**
 * Lines an edit or a write adds and removes: from the diff its result reports, else from its input. Null when neither
 * says. Only the outermost input record that says counts, since providers can nest a copy of the same edit.
 */
export function toolLineCounts(call: ToolCall, output: JsonValue | null = null, kind = toolLine(call).kind): LineCounts | null {
  const editing = kind === "edit" || kind === "write" || kind === "delete" || kind === "move"
  const result = asRecord(output) ?? {}
  if (failed(result)) return null
  if (result.truncated !== true) {
    const diff = toolOutputDiff(result) ?? (editing ? resultDiff(result) : null)
    if (diff) return diffCounts(diff)
    if (!editing || Array.isArray(result.changes)) return null
    // Cursor saved sessions can carry just the totals.
    const { linesAdded, linesRemoved, linesCreated } = record(result.status === "success" ? result.value : result.success)
    const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
    if (count(linesAdded) && count(linesRemoved)) return { additions: linesAdded, deletions: linesRemoved }
    if (kind === "write" && count(linesCreated)) return { additions: linesCreated, deletions: 0 }
  }
  if (!editing) return null
  const fields = editInput(call.input, kind === "write")
  if (fields) return inputCounts(fields, kind === "write")
  const content = kind === "edit" ? shellWriteContent(call.input) : null
  return content ? { additions: lines(content).length, deletions: 0 } : null
}
