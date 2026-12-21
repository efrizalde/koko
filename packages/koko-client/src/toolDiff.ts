import { toolOutputDiff } from "./toolActivity.ts"
import type { JsonValue } from "./types.ts"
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

function snippet(edit: Fields): string | null {
  const before = edit.old_string ?? edit.oldString ?? edit.oldText ?? edit.TargetContent ?? edit.target_content ?? edit.Target
  const after = edit.new_string ?? edit.newString ?? edit.newText ?? edit.ReplacementContent ?? edit.replacement_content ?? edit.Replacement
  return typeof before === "string" && typeof after === "string" ? replacement(before, after) : null
}

// A preview rebuilt from the call arguments is only trustworthy for one
// file (#302): a multi-file patch or a replace-all edit cannot be checked
// against the result, so those keep the original detail view. A diff the
// provider reported in its result is not rebuilt and stays as reported.
function patchFileCount(patch: string): number {
  const named = patch.match(/^\*\*\* (?:Add|Update|Delete) File:/gm)?.length ?? 0
  if (named) return named
  const git = patch.match(/^diff --git /gm)?.length ?? 0
  if (git) return git
  return patch.match(/^--- .*\n\+\+\+ /gm)?.length ?? 0
}

function replaceAll(fields: Fields): boolean {
  return fields.replace_all === true || fields.replaceAll === true
}

function inputPatch(fields: Fields, write: boolean): string | null {
  if (replaceAll(fields)) return null
  for (const value of [fields.patchText, fields.patch_text, fields.patch, fields.diff, fields.input]) {
    if (typeof value === "string" && /^(?:\*\*\* Begin Patch|diff --git |@@|[-+])/m.test(value)) {
      return patchFileCount(value) > 1 ? null : value
    }
  }
  const edits = array(fields.edits ?? fields.ReplacementChunks ?? fields.replacement_chunks)
  if (edits.length) {
    const paths = new Set<string>()
    for (const edit of edits) {
      const editFields = record(edit)
      if (replaceAll(editFields)) return null
      const path = string(editFields.file_path) || string(editFields.filePath) || string(editFields.path)
      if (path) paths.add(path)
    }
    if (paths.size > 1) return null
    const parts = edits.map(edit => snippet(record(edit)))
    return parts.every(Boolean) ? parts.join("\n@@\n") : null
  }
  const content = fields.content ?? fields.CodeContent ?? fields.Content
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
  const diff = string(file.diff) || string(file.patch)
  if (diff.trim()) return diff
  if (file.op === "delete" && typeof file.oldText === "string") return replacement(file.oldText, "")
  if (file.op === "create" && typeof file.newText === "string") return replacement("", file.newText)
  if (typeof file.new === "string") return replacement(string(file.old), file.new)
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
    const path = string(file.path) || string(file.filePath)
    const source = string(file.sourcePath)
    const title = source ? `${source} → ${path}` : path
    patches.push(title && !patch.startsWith("diff --git ") ? `diff ${title}\n${patch}` : patch)
  }
  return patches.join("\n") || null
}

/** A successful tool's reported diff wins over a preview reconstructed from its arguments. */
export function toolDiff(kind: string, input: JsonValue, output: JsonValue | null): string | null {
  // A truncated result cannot verify a preview against the full edit.
  if (record(output).truncated === true) return null
  const reported = toolOutputDiff(output)
  if (reported) return reported
  if (kind !== "edit" && kind !== "write" && kind !== "delete" && kind !== "move") return null

  const result = record(output)
  const details = record(result.details)
  const metadata = record(result.metadata)
  const structured = record(result.structured)
  const fields = record(input)
  return structuredPatch(structured.structuredPatch)
    ?? filePatches(array(details.perFileResults))
    ?? filePatch(details)
    ?? filePatches(array(metadata.files))
    ?? filePatch(metadata)
    ?? filePatches(array(result.diffs))
    ?? filePatch(record(result.value))
    ?? snippet(structured)
    ?? inputPatch(fields, kind === "write")
    ?? inputPatch(record(fields.raw), kind === "write")
}
