import assert from "node:assert/strict"
import test from "node:test"
import { parseAgentItemResult } from "../src/agentItemTools.ts"
import { parseDelegateResult, parseSendResult, sendStateWord } from "../src/orchestrationTools.ts"
import { responseImages } from "../src/responseImages.ts"
import { toolLine } from "../src/toolActivity.ts"
import { toolPreview, rawToolOutput } from "../src/toolPreview.ts"
import { previewTitle } from "../src/toolPreviewDisplay.ts"
import { toolSurface } from "../src/toolSurface.ts"
import { nativeName } from "../src/nativeToolResult.ts"

const codex = value => ({
  type: "dynamicToolCall", status: "completed", arguments: { html: "private source" },
  contentItems: [{ type: "inputText", text: typeof value === "string" ? value : JSON.stringify(value) }],
})
const call = (name, input = {}) => ({ id: "call", name: "koko_" + name, input })
const preview = (name, data, input) => toolPreview(call(name, input), codex(data), "", false, true)

test("Codex completions preserve task cards, child links and held delivery", () => {
  const task = { kind: "task", action: "created", id: "a", key: "KK-1", title: "Fix" }
  assert.deepEqual(parseAgentItemResult(codex(task)), parseAgentItemResult(task))
  assert.equal(parseDelegateResult(codex({ task_id: "a", thread_id: "b", status: "running" })).threadId, "b")
  const send = parseSendResult(codex({ message_id: "1", delivered_as: "held" }))
  assert.equal(sendStateWord(send, true, false), "Held for approval")
})

test("live, imported, MCP and saved HTML results preserve diagnostics and images without rendering source", () => {
  const info = { width: 390, contentHeight: 35, capturedHeight: 80, missingImages: ["x.png"], consoleMessages: [{ level: "log", text: "ready" }] }
  const meta = { type: "text", text: JSON.stringify(info) }
  const image = { type: "image", mimeType: "image/png", data: "AAABBBCCC" }
  const live = codex({ _koko_content: [meta, image] })
  const saved = { ...codex({ _koko_content: [meta, { ...image, data: undefined, omitted: true }] }),
    previewImage: { ...image, data: { koko_media: { hash: "a".repeat(64), mime: "image/png", size: 28 } } } }
  for (const result of [live, live.contentItems, saved, { result: { content: [meta, image] } }]) {
    const p = toolPreview({ ...call("html_preview"), name: "mcp__koko__koko_html_preview" }, result, "", false, true)
    assert.equal(previewTitle(p), "HTML preview")
    assert.match(p.text, /390 × 35 px.*80 px/)
    assert.match(p.text, /Missing image · x.png/)
    assert.match(p.text, /log · ready/)
    assert.doesNotMatch(p.text, /private source|unavailable/)
    assert.equal(responseImages(result).length, 1)
  }
  assert.match(responseImages(saved)[0].source, /^koko:\/\/asset\//)
  const nested = { result: saved.contentItems, previewImage: saved.previewImage }
  assert.match(toolPreview(call("html_preview"), nested, "", false, true).text, /390 × 35 px/)
  assert.doesNotMatch(rawToolOutput(live, ""), /AAABBBCCC/)
  assert.doesNotMatch(rawToolOutput(live.contentItems, ""), /AAABBBCCC/)
  assert.match(preview("html_preview", info).text, /unavailable/)
  assert.equal(toolPreview(call("html_preview"), codex("Capture failed"), "", true, true).message, "Capture failed")
})

test("files, diffs, terminal state and task criteria keep their domain semantics", () => {
  const file = preview("read_file", { content: '{"result":"literal"}', truncated: true }, { path: "a.json" })
  assert.equal(file.kind, "read")
  assert.equal(file.text, '{"result":"literal"}')
  assert.equal(previewTitle(file), "a.json · Partial file")
  assert.equal(preview("list_files", { entries: [{ path: "src", kind: "directory" }] }).entries[0].directory, true)
  assert.match(preview("workspace_diff", { head: { branch: "dev", branch_mismatch: true, note: "wrong branch" }, patch: "+a" }).text, /dev\nwrong branch\n\+a/)
  assert.equal(preview("run_in_terminal", { exit_code: 1, output: "failed" }, { command: "test" }).exitCode, 1)
  assert.match(preview("task_read", { title: "Build", criteria: [{ checked: true, text: "done" }] }).text, /✓ done/)
  const results = preview("threads_search", { threads: [{ thread: { id: "a", title: "A" }, snippet: "hello" }] })
  assert.equal(results.target, "thread")
  assert.deepEqual(results.rows, [{ id: "a", label: "A", detail: "hello" }])
  assert.equal(toolLine(call("html_preview")).verb, "Previewed HTML")
  assert.equal(toolSurface(call("computer_note")).kokoTool, "note")
})

test("native tool families render their result instead of transport status or arguments", () => {
  const cases = {
    list_terminals: [{ terminals: [{ title: "Shell", alive: true }] }, "Running"],
    read_terminal: [{ truncated: true, content: "output" }, "Earlier output omitted"],
    runtime_tasks: [{ tasks: [{ title: "Build", status: "running" }] }, "Build"],
    project_map: [{ commands: [{ name: "start", run: "bun dev" }] }, "bun dev"],
    thread_context: [{ thread: { title: "Chat" }, project: { name: "Docs" } }, "Docs"],
    thread_read: [{ messages: [{ role: "user", text: "Question" }], next_before_seq: 2 }, "More available"],
    thread_snooze: [{ snoozed_indefinitely: true }, "Snoozed indefinitely"],
    thread_rename: [{ title: "Keep", renamed: false }, "Unchanged"],
    pending_questions: [{ questions: [{ title: "Agent", questions: [{ question: "Which?" }] }] }, "Which?"],
    agent_wait: [{ agents: [{ title: "Check", status: "running" }], wait_timed_out: true }, "Wait timed out"],
    agent_status: [{ agents: [{ title: "Child", status: "failed" }] }, "failed"],
    agent_capabilities: [{ harnesses: [{ provider: "codex", models: [{ id: "example" }] }] }, "example"],
    tasks_list: [{ tasks: [{ id: "t", title: "Work", key: "KK-1" }] }, "KK-1"],
    notes_search: [{ notes: [{ id: "n", title: "Notes", snippet: "Found" }] }, "Found"],
    project_memory: ["Saved as #3.", "Saved as #3."],
    schedule_propose: [{ name: "Daily", status: "waiting_for_approval" }, "waiting for approval"],
    machines: [{ machines: [{ name: "Mac", online: false }] }, "Offline"],
    git: [{ commits: [{ hash: "abcd", subject: "Change" }] }, "Change"],
    html_publish: [{ visual: { title: "Chart" } }, "Chart"],
    request_login: [{ status: "signed_in" }, "signed in"],
  }
  for (const [name, [data, expected]] of Object.entries(cases)) {
    for (const prefix of ["", "mcp__koko__", "koko/", "mcp_koko_"]) {
      const tool = { ...call(name), name: prefix + "koko_" + name }
      assert.equal(nativeName(tool.name), name)
      const p = toolPreview(tool, codex(data), "", false, true)
      assert.ok(JSON.stringify(p).includes(expected), tool.name)
      assert.doesNotMatch(JSON.stringify(p), /private source|dynamicToolCall/)
    }
  }
})

test("malformed completions and empty data have a useful fallback", () => {
  assert.equal(preview("read_file", { content: "" }).text, "Empty file")
  assert.equal(preview("list_files", { entries: [] }).text, "No files listed")
  assert.equal(preview("tasks_list", "{invalid").text, "{invalid")
  assert.equal(preview("tasks_list", { tasks: [] }).rows.length, 0)
  assert.equal(preview("request_secret", { status: "saved", message: "private" }).text, "saved")
  assert.equal(nativeName("custom_koko_html_preview"), undefined)
})
