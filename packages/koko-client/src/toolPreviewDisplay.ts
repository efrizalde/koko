import type { ToolPreview } from "./toolPreviewTypes.ts"

/** The result surface owns the title on both clients. */
export function previewTitle(p: ToolPreview | null): string {
  switch (p?.kind) {
    case "records": return p.title
    case "read": return p.path + (p.truncated ? " · Partial file" : "")
    case "text": return p.title || "Output"
    case "command": return "Terminal"
    case "tests": return "Test results"
    case "gitStatus": return "Git status"
    case "gitLog": return "Commit history"
    case "search": {
      const count = p.groups.reduce((n, group) => n + group.matches.length, 0)
      return count === 1 ? "1 match" : `${count} matches`
    }
    case "list": return p.truncated ? "Files · Partial list" : "Files"
    case "json": return "JSON"
    case "web": return "Web results"
    case "agent": return "Agent"
    case "error": return "Error"
    default: return "Output"
  }
}

/** Keep the failure heading out of the expanded assertion details. */
export function failureParts(failure: string, index: number) {
  const [first, ...rest] = failure.split(/\r?\n/)
  const title = first?.replace(/^\(fail\)\s*/, "") || "Failure " + (index + 1)
  return { title, detail: rest.join("\n").trimEnd() }
}

/** Selectable text for copying and the full detail view. */
export function previewText(p: ToolPreview): string {
  switch (p.kind) {
    case "records":
      return [p.title, ...p.rows.map(row => [row.label, row.detail].filter(Boolean).join("\n"))].join("\n")
    case "read":
      return p.text
    case "search":
      return p.groups.map((g) => `${g.path}\n${g.matches.map((m) => `${m.line ?? ""}: ${m.text}`).join("\n")}`).join("\n\n")
    case "list":
      return p.entries.map((e) => `${e.directory ? "▸ " : "  "}${e.path}`).join("\n")
    case "command":
      return [
        `$ ${p.command}`,
        p.text,
        p.exitCode != null ? `Exit: ${p.exitCode}` : "",
        p.durationMs != null ? `Duration: ${p.durationMs} ms` : "",
      ]
        .filter(Boolean)
        .join("\n")
    case "tests":
      return [`Passed: ${p.passed ?? "–"}  Failed: ${p.failed ?? "–"}  Skipped: ${p.skipped ?? "–"}`, p.text]
        .filter(Boolean)
        .join("\n")
    case "gitStatus":
      return (
        [p.branch ?? "", ...p.files.map((f) => `${f.status}  ${f.oldPath ? `${f.oldPath} → ` : ""}${f.path}`)]
          .filter(Boolean)
          .join("\n") || "No changes reported"
      )
    case "gitLog":
      return p.commits.map((c) => [c.hash, c.message, c.author, c.date].filter(Boolean).join("  ")).join("\n")
    case "web":
      return p.results.map((r) => [r.title, r.url, r.snippet].filter(Boolean).join("\n")).join("\n\n")
    case "agent":
      return [p.task, p.status, p.progress, p.result, p.usage].filter(Boolean).join("\n")
    case "error":
      return [p.message, p.location, p.detail].filter(Boolean).join("\n")
    case "json":
      return JSON.stringify(p.value, null, 2) ?? ""
    case "text":
      return p.text
  }
}

export interface FileNode {
  name: string
  path: string
  directory: boolean
  children: Map<string, FileNode>
}

/** Tail slice for command output, dropping a broken leading line after a char cut. */
export function commandOutputWindow(
  text: string,
  maxChars: number,
  maxLines: number,
): { text: string; truncated: boolean } {
  let body = text.trimEnd()
  if (!body) return { text: "", truncated: false }
  let truncated = false
  if (body.length > maxChars) {
    truncated = true
    const slice = body.slice(-maxChars)
    const newline = slice.indexOf("\n")
    body = newline >= 0 && newline < slice.length - 1 ? slice.slice(newline + 1) : slice
  }
  const lines = body.split("\n")
  if (lines.length > maxLines) {
    truncated = true
    body = lines.slice(-maxLines).join("\n")
  }
  return { text: body, truncated }
}

/** Keep source line numbers separate from the text used by Copy and Find. */
export function numberedSource(text: string, first: number): string {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/)
  const width = String(first + lines.length - 1).length
  return lines.map((line, i) => String(first + i).padStart(width) + "  " + line).join("\n")
}

/** Only build the visible prefix. Keep the original target even for absolute or very deep paths. */
export function fileTree(entries: Extract<ToolPreview, { kind: "list" }>["entries"]): FileNode[] {
  const root = new Map<string, FileNode>()
  for (const entry of entries.slice(0, 200)) {
    let nodes = root
    const parts = entry.path.split(/[\\/]+/).filter(Boolean)
    if (parts.length > 12) parts.splice(11, parts.length, parts.slice(11).join("/"))
    for (const [i, name] of parts.entries()) {
      const directory = i < parts.length - 1 || entry.directory
      let node = nodes.get(name)
      if (!node) {
        node = { name, path: entry.path, directory, children: new Map() }
        nodes.set(name, node)
      }
      if (directory) node.directory = true
      nodes = node.children
    }
  }
  return [...root.values()]
}
