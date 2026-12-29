import type { JsonValue } from "./types.ts"

/** Presentation data for an expanded tool result. The caller retains the original output for View raw. */
export type ToolPreview =
  | { kind: "records"; title: string; rows: { label: string; detail: string; id?: string }[]; target?: "thread" | "note" | "task" }
  | { kind: "read"; path: string; startLine: number; text: string; truncated?: boolean }
  | { kind: "search"; groups: { path: string; matches: { line?: number; text: string }[] }[] }
  | { kind: "list"; entries: { path: string; directory: boolean }[]; truncated?: boolean }
  | { kind: "command"; command: string; text: string; exitCode?: number; durationMs?: number }
  | { kind: "tests"; passed?: number; failed?: number; skipped?: number; failures: string[]; text: string }
  | { kind: "gitStatus"; branch?: string; files: { path: string; status: string; oldPath?: string }[] }
  | { kind: "gitLog"; commits: { hash: string; message: string; author?: string; date?: string }[] }
  | { kind: "web"; results: { url: string; title: string; snippet?: string }[] }
  | { kind: "agent"; task: string; status: string; result?: string; usage?: string; progress?: string }
  | { kind: "error"; message: string; location?: string; detail?: string }
  | { kind: "json"; value: JsonValue }
  | { kind: "text"; text: string; title?: string; format?: "diff" | "terminal" }

export type CommandPreview = Extract<ToolPreview, { kind: "tests" | "gitStatus" | "gitLog" | "command" | "text" | "read" }>
