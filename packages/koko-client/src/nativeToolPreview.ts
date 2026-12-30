import { fields, nativeName, nativeResult } from "./nativeToolResult.ts"
import { responseImages } from "./responseImages.ts"
import type { ToolPreview } from "./toolPreviewTypes.ts"
import type { ToolCall } from "./types.ts"

const titles: Record<string, string> = {
  html_preview: "HTML preview", html_publish: "Inline visual", preview_open: "Preview panel",
  workspace_diff: "Workspace changes", project_map: "Project map", project_memory: "Project memory", runtime_tasks: "Background tasks",
  list_terminals: "Terminals", read_terminal: "Terminal output", thread_context: "Thread context",
  threads_search: "Matching threads", thread_read: "Conversation", thread_snooze: "Thread reminder",
  thread_rename: "Thread name", thread_interrupt: "Thread interruption", schedule_propose: "Schedule proposal",
  pending_questions: "Pending questions", answer_question: "Agent answer", ask_user: "Question",
  request_login: "Sign-in", request_secret: "Secret request", request_pick: "Selection",
  request_permission: "Permission request", machines: "Machines", project_add_to_machine: "Project setup",
  git: "Git", coordinator_propose_brief: "Project brief", coordinator_propose_settings: "Project settings",
  coordinator_propose_note_changes: "Note changes", agent_capabilities: "Agent capabilities",
  agent_wait: "Agent progress", agent_cancel: "Agent cancellation", agent_status: "Agent status",
  notes_search: "Matching notes", tasks_list: "Tasks", note_read: "Note", task_read: "Task",
  note_create: "Note", note_update: "Note", note_append: "Note",
  task_create: "Task", task_update: "Task", task_claim: "Task",
}

const str = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : ""
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const join = (...parts: unknown[]) => parts.map(str).filter(Boolean).join(" · ")
const lines = (...parts: unknown[]) => parts.map(str).filter(Boolean).join("\n")
const words = (s: unknown) => str(s).replaceAll("_", " ")

function summary(value: unknown): string {
  const row = fields(value)
  return join(row.key, row.title || row.name || row.path || row.label || row.provider || row.id,
    words(row.status_label || row.status || row.state), row.snippet || row.description) || str(value)
}

function changes(value: unknown): string {
  const diff = fields(value), head = fields(diff.head)
  const warning = head.branch_mismatch && (head.note || join("Unexpected branch", head.expected_branch && "Expected " + str(head.expected_branch)))
  return lines(join(diff.name, head.branch || head.detached_commit), warning,
    diff.patch_truncated && "Partial diff", list(diff.files).map(file => {
      const { additions, deletions } = fields(file)
      return join(summary(file), typeof additions === "number" && "+" + additions, typeof deletions === "number" && "−" + deletions)
    }).join("\n"), diff.patch)
}

function diagnostics(data: Record<string, unknown>, original: unknown): string {
  const height = data.contentHeight ?? data.content_height
  const captured = data.capturedHeight ?? data.captured_height
  return lines(data.width && height != null && join(str(data.width) + " × " + str(height) + " px",
    captured != null && captured !== height && "Captured " + str(captured) + " px"),
    !responseImages(original).length && "Screenshot unavailable for this preview.",
    ...list(data.missingImages ?? data.missing_images).map(path => "Missing image · " + str(path)),
    ...list(data.consoleMessages ?? data.console_messages).map(entry => {
      const msg = fields(entry)
      return lines(join(msg.level, msg.text || msg.message || entry), msg.stack)
    }))
}

/** Render Koko's domain objects before generic shell, agent and JSON heuristics. */
export function nativePreview(call: ToolCall, original: unknown, isError: boolean): ToolPreview | null {
  const name = nativeName(call.name)
  if (!name || original == null) return null
  const result = nativeResult(original), data = fields(result), input = fields(call.input)
  if (isError) {
    const message = str(data.message || fields(data.error).message || data.error || result)
    return message ? { kind: "error", message } : null
  }
  const title = titles[name]
  const text = (body: string, format?: "diff" | "terminal"): ToolPreview | null =>
    body ? { kind: "text", title, text: body, format } : null
  const truncated = data.truncated && "Partial result"
  const rows = (items: unknown, render = summary, target?: "thread" | "note" | "task", context?: string): ToolPreview | null => {
    if (!Array.isArray(items) || !title) return null
    const body = items.map(item => {
      const line = render(item)
      const at = line.indexOf("\n")
      const id = str(fields(target === "thread" ? fields(item).thread : item).id)
      return { label: at < 0 ? line : line.slice(0, at), detail: at < 0 ? "" : line.slice(at + 1), ...(target && id && { id }) }
    })
    if (body.some(row => !row.label)) return null
    return { kind: "records", target, rows: body, title: join(title, items.length, context, truncated,
      data.wait_timed_out && "Wait timed out", data.has_pending_question && "Question pending",
      (data.next_cursor || data.next_before_seq) && "More available") }
  }
  switch (name) {
    case "html_preview": return text(diagnostics(data, original))
    case "html_publish": return text(lines(fields(data.visual).title || input.title, words(data.status), data.label))
    case "preview_open": return text(lines(join(words(data.status), data.target), data.message))
    case "request_pick": return text(join(words(data.status), words(data.kind), data.path))
    case "request_login": case "request_secret": case "request_permission":
      return text(words(data.status) || "No status returned")
    case "read_file": {
      if (typeof data.content !== "string") return null
      const path = str(input.path || data.path)
      if (!data.content && !data.truncated) return { kind: "text", title: path, text: "Empty file" }
      return { kind: "read", path, startLine: 1, text: data.content, truncated: !!data.truncated }
    }
    case "list_files": {
      if (!Array.isArray(data.entries)) return null
      if (!data.entries.length) return { kind: "text", title: "Files", text: "No files listed" }
      const entries = data.entries.map(fields).map(e => ({ path: str(e.path || e.name), directory: e.kind === "directory" }))
      return { kind: "list", truncated: !!data.truncated, entries }
    }
    case "workspace_diff": return text(lines(changes(data), ...list(data.repos).map(changes)) || (Array.isArray(data.files) ? "No changes" : ""), "diff")
    case "read_terminal": return text(lines(join(fields(data.terminal).title, data.truncated && "Earlier output omitted"), data.content), "terminal")
    case "run_in_terminal": return {
      kind: "command", command: str(input.command),
      text: lines(data.status !== "exited" && words(data.status), data.output || result),
      ...(typeof data.exit_code === "number" && { exitCode: data.exit_code }),
    }
    case "list_terminals": return rows(data.terminals, e => {
      const t = fields(e)
      return lines(join(t.title || t.id, t.alive ? "Running" : "Exited", t.exit_code), t.cwd)
    })
    case "runtime_tasks": return rows(data.tasks, task => lines(summary(task), fields(task).detail))
    case "tasks_list": return rows(data.tasks, summary, "task")
    case "notes_search": return rows(data.notes, note => lines(fields(note).title, fields(note).snippet), "note")
    case "threads_search": return rows(data.threads, hit => lines(summary(fields(hit).thread), fields(hit).snippet), "thread")
    case "thread_read": return rows(data.messages, m => {
      const msg = fields(m)
      return lines(join(msg.role, msg.created_at, msg.text_truncated && "Partial message"), msg.text)
    })
    case "thread_context": return text(lines(join(fields(data.project).name, fields(data.thread).title), fields(data.thread).cwd,
      join(fields(data.thread).provider, fields(data.thread).model, fields(data.thread).effort), ...list(data.tasks).map(summary)))
    case "thread_snooze": return text(data.snoozed_indefinitely ? "Snoozed indefinitely" : data.snoozed_until ? "Snoozed until " + str(data.snoozed_until) : data.snoozed_indefinitely === false ? "Awake" : "")
    case "thread_rename": return text(data.renamed === false ? join("Unchanged", data.title) : [data.previous_title, data.title].filter(Boolean).join(" → "))
    case "schedule_propose": return text(lines(join(data.name, words(data.status)), join(...Object.values(fields(input.timing))), input.time_zone))
    case "pending_questions": return rows(data.questions, q => {
      const questions = list(fields(q).questions).map(v => lines(fields(v).question, list(fields(v).options).map(summary).join(" / ")))
      return lines(summary(q), ...questions)
    })
    case "agent_capabilities": {
      const limits = fields(data.limits)
      const active = typeof limits.active_children === "number" && typeof limits.max_active_children === "number"
        ? limits.active_children + "/" + limits.max_active_children + " active" : undefined
      return rows(data.harnesses, h => {
        const harness = fields(h)
        return lines(harness.provider, harness.unavailable_reason || list(harness.models).map(summary).join(", "))
      }, undefined, active)
    }
    case "agent_cancel": case "thread_interrupt": return text(lines(summary(data), data.error))
    case "agent_status": case "agent_wait": return rows(data.agents ?? data.tasks, a => {
      const agent = fields(a)
      return lines(join(summary(a), typeof agent.elapsed_ms === "number" && Math.round(agent.elapsed_ms / 1000) + " s"), agent.result, agent.error)
    })
    case "machines": return rows(data.machines, m => {
      const machine = fields(m)
      return lines(join(summary(m), typeof machine.online === "boolean" && (machine.online ? "Online" : "Offline")),
        list(machine.capabilities).map(summary).join(", "))
    })
    case "note_read": case "task_read": case "note_create": case "note_update": case "note_append":
    case "task_create": case "task_update": case "task_claim":
      return text(lines(join(words(data.action), summary(data)), truncated, data.body, ...list(data.criteria).map(c => (fields(c).checked ? "✓ " : "○ ") + str(fields(c).text)), ...list(data.changes)))
    case "project_memory": return text(str(result))
    case "project_map": {
      const section = data.layout ?? data.commands ?? data.busy ?? data.removed ?? data.entries ?? data.repos
      return rows(section, r => {
        const entry = fields(r)
        return lines(join(entry.path || entry.name || r, entry.path && entry.name, entry.branch, entry.head, entry.kind,
          typeof entry.files === "number" && entry.files + " files", typeof entry.commits === "number" && entry.commits + " commits"),
          entry.run || entry.subject)
      })
    }
    case "git": {
      if (Array.isArray(data.commits)) return {
        kind: "gitLog", commits: data.commits.map(fields).map(c => ({
          hash: str(c.short || c.hash), author: str(c.author), date: str(c.date), message: str(c.subject),
        })),
      }
      if (Array.isArray(data.changes)) return {
        kind: "gitStatus", branch: join(data.branch || data.head, data.merge_in_progress && "Merge in progress",
          data.changes_truncated && "Partial list"),
        files: data.changes.map(fields).map(c => ({ path: str(c.path), status: str(c.code) })),
      }
      if (Array.isArray(data.branches)) return rows(data.branches, b => {
        const branch = fields(b)
        return join(branch.name, branch.is_current && "Current", branch.upstream)
      })
      if (Array.isArray(data.files)) return text(lines(data.scope, changes(data), ...list(data.untracked).map(summary)), "diff")
      return text(lines(join(input.op, words(data.status), data.branch, data.commit), data.url, data.message, data.error))
    }
    default:
      if (!title) return null
      return text(lines(join(data.title || data.name || data.machine, words(data.status || data.state)), data.note || data.message, data.url))
  }
}
