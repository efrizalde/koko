import { stripAnsi } from "./terminalText.ts"
import { gitShowBlobPath, gitSubcommandArgs, meaningfulCommandTokens, singleShellCommand, stripCommandWrappers } from "./toolActivity.ts"
import type { JsonValue } from "./types.ts"
import type { CommandPreview } from "./toolPreviewTypes.ts"

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/
const ERROR_PREFIX = /^(?:fatal|error):/i

function looksLikeUnifiedDiff(text: string): boolean {
  const lines = text.split("\n")
  let firstDiff = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (
      line.startsWith("diff --git ") ||
      HUNK_HEADER.test(line) ||
      (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ "))
    ) {
      firstDiff = i
      break
    }
  }
  if (firstDiff < 0) return false
  for (let i = 0; i < firstDiff; i += 1) {
    if (ERROR_PREFIX.test(lines[i]!)) return false
  }
  return true
}

export function commandPreview(command: string, text: string, _output: JsonValue | null): CommandPreview | null {
  // Shell composition makes it impossible to associate the output with one command.
  const single = singleShellCommand(command)
  if (!single) return null
  const clean = stripAnsi(text)
  const lines = clean.split("\n")
  const tokens = meaningfulCommandTokens(single)
  const git = gitSubcommandArgs(tokens)
  if (git?.subcommand === "show") {
    const blob = gitShowBlobPath(git.args)
    if (blob) {
      const normalized = clean.replace(/\r\n/g, "\n")
      if (!normalized.trim() || ERROR_PREFIX.test(normalized.trimStart()) || /^tree\s+[^\n]+\n\n/.test(normalized)) {
        return null
      }
      return { kind: "read", path: blob, startLine: 1, text: normalized }
    }
  }
  if (git?.subcommand === "diff" || git?.subcommand === "show") {
    const normalized = clean.replace(/\r\n/g, "\n")
    if (!looksLikeUnifiedDiff(normalized)) return null
    return { kind: "text", title: git.subcommand === "show" ? "Commit" : "Changes", text: normalized, format: "diff" }
  }
  if (git?.subcommand === "status" || git?.subcommand === "log") {
    if (lines.some((line) => ERROR_PREFIX.test(line))) return null
    if (git.subcommand === "status") {
      const files: { path: string; status: string; oldPath?: string }[] = []
      let branch: string | undefined
      let recognized = false,
        untracked = false
      for (const line of lines) {
        const head = line.match(/^##\s+(.+?)(?:\.\.\..*|\s+\[.*)?$/) || line.match(/^On branch (.+)$/)
        if (head) {
          branch = head[1]
          recognized = true
          continue
        }
        if (/^(?:Untracked files:|Changes (?:to be committed|not staged for commit):)/.test(line)) {
          untracked = line.startsWith("Untracked")
          recognized = true
          continue
        }
        if (/^(?:nothing to commit|working tree clean|No commits yet)/.test(line)) recognized = true
        const porcelain = line.match(/^(?!  )([ MADRCU?!][ MADRCU?!]) (.+)$/)
        const human = line.match(/^\s+(modified|new file|deleted|renamed|copied|both modified):\s+(.+)$/i)
        const untrackedPath = untracked && /^\s+\S/.test(line) && !/^\s*\(/.test(line) ? line.trim() : undefined
        if (porcelain || human || untrackedPath) {
          const status = porcelain?.[1] ?? human?.[1] ?? "??"
          const path = porcelain?.[2] ?? human?.[2] ?? untrackedPath!
          // Only a rename or copy carries "old -> new"; the same arrow in
          // any other status is part of the file name itself.
          const renamed = /[RC]/.test(status) || /^(?:renamed|copied)$/i.test(status)
          const arrow = renamed ? path.indexOf(" -> ") : -1
          files.push(
            arrow >= 0 ? { path: path.slice(arrow + 4), oldPath: path.slice(0, arrow), status } : { path, status },
          )
          recognized = true
        }
      }
      return recognized ? { kind: "gitStatus", branch, files } : null
    }
    const commits: { hash: string; message: string; author?: string; date?: string }[] = []
    for (const line of lines) {
      const full = line.match(/^commit ([0-9a-f]{7,64})(?:\s|$)/i)
      const short = line.match(/^([0-9a-f]{7,64})\s+(.+)$/i)
      if (full) commits.push({ hash: full[1]!, message: "" })
      else if (short) commits.push({ hash: short[1]!, message: short[2]! })
      else if (commits.length) {
        const last = commits[commits.length - 1]!
        if (line.startsWith("Author: ")) last.author = line.slice(8).trim()
        else if (line.startsWith("Date: ")) last.date = line.slice(6).trim()
        else if (/^    \S/.test(line) && !last.message) last.message = line.trim()
      }
    }
    return commits.length ? { kind: "gitLog", commits } : null
  }
  const unwrapped = stripCommandWrappers(single).trim()
  if (
    !/^(?:cargo\s+(?:nextest\s+run|test)|bun\s+test|pytest|(?:npx\s+)?(?:vitest|jest)|node\s+(?:\S+\s+)*--test|(?:npm|pnpm|yarn)\s+(?:run\s+)?test)(?:\s|$)/i.test(
      unwrapped,
    )
  )
    return null
  let passed: number | undefined, failed: number | undefined, skipped: number | undefined
  let cargo = false
  for (const line of lines) {
    const rust = /^test result: (?:ok|FAILED)\./.test(line)
    const summary =
      rust ||
      /^\s*Tests:?\s+/.test(line) ||
      /^=+\s+.*\s+=+\s*$/.test(line) ||
      /^\s*\d+\s+(?:pass|fail|skip)\s*$/.test(line) ||
      /^\s*Summary\s+.*\btests? run:/.test(line) ||
      /^\s*\d+\s+(?:passed|failed|skipped)(?:\b.*)?\bin\s+[\d.]+s\s*$/.test(line)
    if (summary) {
      if (rust && !cargo) {
        passed = failed = skipped = 0
        cargo = true
      }
      for (const match of line.matchAll(/\b(\d+)\s+(passed|failed|skipped|ignored|pending|pass|fail|skip)\b/gi)) {
        const n = Number(match[1]),
          key = match[2]!.toLowerCase()
        if (key.startsWith("pass")) passed = rust ? (passed ?? 0) + n : n
        else if (key.startsWith("fail")) failed = rust ? (failed ?? 0) + n : n
        else skipped = rust ? (skipped ?? 0) + n : n
      }
    }
    const node = line.match(/^\s*(?:#|ℹ)\s*(pass|fail|skipped)\s+(\d+)\s*$/i)
    if (node) {
      if (node[1] === "pass") passed = Number(node[2])
      else if (node[1] === "fail") failed = Number(node[2])
      else skipped = Number(node[2])
    }
  }
  if (passed === undefined && failed === undefined && skipped === undefined) return null
  const failures: string[] = []
  for (let i = 0; i < lines.length && failures.length < 50; i++) {
    const failureStart = /^(?:FAIL(?:ED)?\s|\s*[✗✖×]\s|\s*\(fail\)\s|not ok\s|thread .+ panicked at)/
    if (failureStart.test(lines[i]!)) {
      const detail = [lines[i]!.trim()]
      while (
        i + 1 < lines.length &&
        detail.length < 8 &&
        lines[i + 1]!.trim() &&
        !/^(?:test result:|\s*Tests\s|=+\s|\s*\d+\s+(?:pass|fail|skip)\s*$)/.test(lines[i + 1]!) &&
        !failureStart.test(lines[i + 1]!)
      )
        detail.push(lines[++i]!.trim())
      failures.push(detail.join("\n").slice(0, 2000))
    }
  }
  return { kind: "tests", passed, failed, skipped, failures, text: clean }
}
