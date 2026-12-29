import { test } from "node:test"
import assert from "node:assert/strict"
import { PROVIDER_DISPLAY_NAME } from "../src/types.ts"
import { toolLine, toolTarget } from "../src/toolActivity.ts"
import { toolPreview, rawToolOutput } from "../src/toolPreview.ts"
import { commandOutputWindow, failureParts, previewTitle, fileTree, numberedSource, previewText } from "../src/toolPreviewDisplay.ts"
const call = (name, input) => ({ id: "1", name, input })

test("an edit without a reliable patch keeps metadata behind View raw", () => {
  const edit = call("edit", { path: "a" })
  const result = { status: "completed", metadata: { files: [{ path: "a" }] } }
  assert.deepEqual(toolPreview(edit, result, "", false, true), { kind: "text", text: "No line diff is available for this edit." })
  assert.deepEqual(JSON.parse(rawToolOutput(result, "")), result)
  assert.equal(toolPreview(edit, { content: "Edited one file" }, "", false, true).text, "Edited one file")
  assert.equal(toolPreview(edit, { error: "Conflict" }, "", true, true).kind, "error")
})

test("PowerShell previews number a contiguous slice without reinterpreting compound commands", () => {
  const cmd = "Get-Content -LiteralPath 'src/my file.ts' | Select-Object -Skip 1846 -First 20"
  const read = (cmd) => toolPreview(call("exec_command", { cmd }), { content: "const a = 1" }, "", false, true)
  assert.deepEqual(read(cmd), { kind: "read", path: "src/my file.ts", startLine: 1847, text: "const a = 1" })
  assert.equal(read(cmd + "; git status").kind, "command")
})

test("a failed Codex test command keeps its counts and failure details", () => {
  const content = "(fail) changed row\n  expected a diff\n\n 3 pass\n 1 fail"
  const result = toolPreview(call("exec_command", { cmd: "bun test" }), { content, exit_code: 1 }, "", true, true)
  assert.equal(result.kind, "tests")
  assert.equal(result.failed, 1)
  assert.match(result.failures[0], /expected a diff/)
  assert.ok(previewText(result).includes(content))
})

test("MCP JSON gets a tree while JSON source files and terminal output stay intact", () => {
  const value = { message: "example", nested: [1, 2] }
  const text = JSON.stringify(value)
  for (const output of [
    text,
    { result: { content: [{ type: "text", text }] } },
    { structuredContent: value, content: "summary" },
  ]) {
    assert.deepEqual(toolPreview(call("mcp__demo__query", {}), output, "", false, true), { kind: "json", value })
  }
  const read = toolPreview(call("Read", { file_path: "a.json" }), { content: text }, "", false, true)
  assert.equal(read.text, text)
  assert.equal(toolPreview(call("Bash", { command: "echo hello" }), text, "", false, true).text, text)
  assert.equal(numberedSource("let a\nlet b\n", 9), " 9  let a\n10  let b")
})

test("OMP text blocks, Antigravity links, and folder paths survive presentation", () => {
  const content = [{ type: "text", text: "src/a.ts:8:alpha\nsrc/a.ts:10:beta" }]
  const search = toolPreview(call("grep", { pattern: "a" }), { content, details: {} }, "", false, true)
  assert.deepEqual(
    search.groups[0].matches.map((m) => m.line),
    [8, 10],
  )
  const fetch = toolPreview(call("WebFetch", { raw: { url: "https://example.org" } }), "body", "", false, true)
  assert.equal(fetch.results[0].snippet, "body")
  const listing = toolPreview(call("LS", {}), "src/\nsrc/a.ts\nsrc/b.ts", "", false, true)
  assert.equal(fileTree(listing.entries)[0].children.get("a.ts").path, "src/a.ts")
})

test("shell output preserves failure metadata", () => {
  assert.deepEqual(
    toolPreview(
      call("exec_command", { cmd: "echo hi" }),
      { stdout: "hi", stderr: "oops", exit_code: 1, duration_ms: 12 },
      "",
      true,
      true,
    ),
    { kind: "command", command: "echo hi", text: "hi\noops", exitCode: 1, durationMs: 12 },
  )
})
test("read and search use activity targets", () => {
  assert.deepEqual(
    toolPreview(
      call("Read", { file_path: "src/a.ts", offset: 2 }),
      { content: [{ type: "text", text: "hello" }] },
      "",
      false,
      true,
    ),
    { kind: "read", path: "src/a.ts", startLine: 2, text: "hello" },
  )
  assert.equal(toolPreview(call("Bash", { command: "rg hello src" }), "src/a.ts:3:hello", "", false, true).kind, "search")
})
test("structured output and image bytes", () => {
  assert.deepEqual(toolPreview(call("mcp__x__items", {}), [1, 2], "", false, true), { kind: "json", value: [1, 2] })
  assert.ok(!rawToolOutput({ type: "image", data: "secretbytes" }, "").includes("secretbytes"))
})
test("agent progress and web results", () => {
  assert.equal(
    toolPreview(call("Task", { prompt: "Investigate" }), { status: "running", progress: "searching" }, "", false, false).kind,
    "agent",
  )
  assert.equal(
    toolPreview(call("web__run", {}), { results: [{ url: "https://example.com", title: "Example" }] }, "", false, true).kind,
    "web",
  )
})
test("provider envelopes and numbered Claude reads", () => {
  const wrapped = {
    result: {
      content: [{ type: "text", text: JSON.stringify({ results: [{ url: "https://example.com", title: "Example" }] }) }],
    },
  }
  assert.equal(toolPreview(call("web_search", {}), wrapped, "", false, true).kind, "web")
  assert.deepEqual(toolPreview(call("Read", { file_path: "a" }), "   12→hello\n   13→world", "", false, true), {
    kind: "read",
    path: "a",
    startLine: 12,
    text: "hello\nworld",
  })
  assert.deepEqual(
    toolPreview(
      call("WebFetch", { url: "https://example.com" }),
      { structuredContent: { title: "Page", content: "Body" } },
      "",
      false,
      true,
    ),
    { kind: "web", results: [{ url: "https://example.com", title: "Page", snippet: "Body" }] },
  )
})
test("failed git and long output retain details", () => {
  assert.equal(
    toolPreview(call("Bash", { command: "git status" }), { stdout: "On branch main", exit_code: 1 }, "", false, true).kind,
    "command",
  )
  const long = "x".repeat(210000) + "TAIL"
  assert.ok(rawToolOutput(long, "").endsWith("TAIL"))
  assert.ok(toolPreview(call("Bash", { command: "echo x" }), long, "", false, true).text.endsWith("TAIL"))
  assert.deepEqual(toolPreview(call("other", {}), { message: "bad", stack: "trace", location: "a:1" }, "", true, true), {
    kind: "error",
    message: "bad",
    detail: "trace",
    location: "a:1",
  })
})

test("result headings count matches and separate failure details", () => {
  const search = toolPreview(call("grep", { pattern: "a" }), "src/a.ts:8:alpha\nsrc/a.ts:10:beta", "", false, true)
  assert.equal(previewTitle(search), "2 matches")
  assert.deepEqual(failureParts("(fail) idle timer\r\nExpected: false\r\nReceived: true", 0), {
    title: "idle timer",
    detail: "Expected: false\nReceived: true",
  })
  assert.deepEqual(failureParts("timeout", 1), { title: "timeout", detail: "" })
})

test("OMP read selectors keep the preview offset and open the actual file", () => {
  const path = "C:\\docs\\plan.md"
  for (const selector of [":38-48", ":38\u201348", ":38:raw", ":raw:38-48"]) {
    assert.deepEqual(toolPreview(call("read", { path: path + selector }), "test", "", false, true),
      { kind: "read", path, startLine: 38, text: "test" })
  }
  for (const literal of ["https://example.org:443", "a:notes", "C:\\dir\\file"]) {
    assert.equal(toolPreview(call("read", { path: literal }), "test", "", false, true).path, literal)
  }
})

test("all registered providers preview standalone git diff and fall back on chained commands", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-const a = 1",
    "+const a = 2",
  ].join("\n")
  const compound = (base) => `${base}; git log --oneline -3`
  const agyOut = `Command exited with code 0.\n\nCommand output:\n${diff}\n`
  const fixtures = {
    "claude-code": ["Bash", { command: "git diff" }, { content: diff }],
    codex: [
      "shell",
      { actions: [{ type: "unknown", command: "cd /repo && git diff" }] },
      { content: diff, exit_code: 0, status: "completed" },
    ],
    opencode: ["bash", { command: "cd /repo; git diff" }, { content: diff, metadata: {} }],
    pi: ["bash", { command: "git diff -- src/a.ts" }, { content: [{ type: "text", text: diff }] }],
    omp: ["bash", { command: "Set-Location C:\\repo; git diff" }, { content: [{ type: "text", text: diff }], details: {} }],
    cursor: ["shell", { command: "git diff" }, { status: "success", value: { exitCode: 0, stdout: diff } }],
    antigravity: ["Bash", { CommandLine: "git diff" }, agyOut],
    "grok-build": ["execute", { raw: { command: 'cmd /c "git diff"' } }, { status: "completed", raw: { stdout: diff }, content: [] }],
    muse: ["Bash", { command: "git diff" }, { content: diff, exit_code: 0, status: "completed" }],
    acp: ["execute", { raw: { command: "git diff" } }, { status: "completed", raw: { stdout: diff }, content: [] }],
  }
  assert.deepEqual(Object.keys(fixtures).sort(), Object.keys(PROVIDER_DISPLAY_NAME).sort())
  for (const [provider, [name, input, output]] of Object.entries(fixtures)) {
    const tool = call(name, input)
    assert.deepEqual(toolLine(tool, true), { verb: "Reviewed", detail: "changes", mono: true, kind: "read" }, provider)
    assert.deepEqual(toolPreview(tool, output, "", false, true), {
      kind: "text",
      title: "Changes",
      text: provider === "antigravity" ? `${diff}\n` : diff,
      format: "diff",
    }, provider)
    const chainedInput = structuredClone(input)
    if (chainedInput.command) chainedInput.command = compound(chainedInput.command)
    else if (chainedInput.CommandLine) chainedInput.CommandLine = compound(chainedInput.CommandLine)
    else if (chainedInput.raw?.command) chainedInput.raw.command = compound(chainedInput.raw.command)
    else if (chainedInput.actions?.[0]?.command) chainedInput.actions[0].command = compound(chainedInput.actions[0].command)
    const chained = call(name, chainedInput)
    assert.equal(toolLine(chained, true).kind, "command", `${provider} compound label`)
    assert.equal(toolPreview(chained, output, "", false, true).kind, "command", `${provider} compound preview`)
  }
  assert.equal(rawToolOutput(agyOut, ""), agyOut)
  assert.deepEqual(
    toolPreview(call("Bash", { command: "git diff" }), "Command exited with code 2.\n\nCommand output:\nfatal: bad", "", false, true),
    { kind: "command", command: "git diff", text: "fatal: bad", exitCode: 2 },
  )
})

test("git grep, ls-files, ls-tree, and tree outputs route to native previews or terminal", () => {
  const grepOut = "\u001b[35msrc/a.ts\u001b[m\u001b[36m:\u001b[m12\u001b[36m:\u001b[mconst foo = 1\nsrc/b.ts:4:export { foo }\n"
  assert.deepEqual(toolPreview(call("Bash", { command: 'git grep -n "foo"' }), grepOut, "", false, true), {
    kind: "search",
    groups: [
      { path: "src/a.ts", matches: [{ line: 12, text: "const foo = 1" }] },
      { path: "src/b.ts", matches: [{ line: 4, text: "export { foo }" }] },
    ],
  })
  assert.equal(toolPreview(call("Bash", { command: 'git grep -l "foo"' }), "src/a.ts\nsrc/b.ts\n", "", false, true).kind, "command")
  assert.equal(toolPreview(call("Bash", { command: 'git grep -n "foo"' }), "fatal: bad revision\n", "", false, true).kind, "command")

  assert.deepEqual(
    toolPreview(call("Bash", { command: "git ls-files apps/gpuix" }), "apps/gpuix/src/a.ts\napps/gpuix/src/b.ts\n", "", false, true),
    {
      kind: "list",
      entries: [
        { path: "apps/gpuix/src/a.ts", directory: false },
        { path: "apps/gpuix/src/b.ts", directory: false },
      ],
    },
  )
  assert.deepEqual(
    toolPreview(call("Bash", { command: "git ls-tree --name-only origin/main src/" }), "src/lib/\nsrc/main.ts\n", "", false, true),
    {
      kind: "list",
      entries: [
        { path: "src/lib", directory: true },
        { path: "src/main.ts", directory: false },
      ],
    },
  )
  assert.equal(toolPreview(call("Bash", { command: "git show HEAD:dir" }), "tree HEAD:dir\n\nfoo.ts\n", "", false, true).kind, "command")
})

test("all registered providers preview git show blob reads as read previews", () => {
  const source = "pub fn find() -> Option<i32> {\n    None\n}\n"
  const agyOut = `Command exited with code 0.\n\nCommand output:\n${source}`
  const fixtures = {
    "claude-code": ["Bash", { command: "git show origin/main:src/a.rs" }, { content: source }],
    codex: [
      "shell",
      { actions: [{ type: "unknown", command: "cd /repo && git show origin/main:src/a.rs" }] },
      { content: source, exit_code: 0, status: "completed" },
    ],
    opencode: ["bash", { command: "cd /repo; git show origin/main:src/a.rs" }, { content: source, metadata: {} }],
    pi: ["bash", { command: "git show origin/main:src/a.rs" }, { content: [{ type: "text", text: source }] }],
    omp: ["bash", { command: "Set-Location C:\\repo; git show origin/main:src/a.rs" }, { content: [{ type: "text", text: source }], details: {} }],
    cursor: ["shell", { command: "git show origin/main:src/a.rs" }, { status: "success", value: { exitCode: 0, stdout: source } }],
    antigravity: ["Bash", { CommandLine: "git show origin/main:src/a.rs" }, agyOut],
    "grok-build": ["execute", { raw: { command: 'cmd /c "git show origin/main:src/a.rs"' } }, { status: "completed", raw: { stdout: source }, content: [] }],
    muse: ["Bash", { command: "git show origin/main:src/a.rs" }, { content: source, exit_code: 0, status: "completed" }],
    acp: ["execute", { raw: { command: "git show origin/main:src/a.rs" } }, { status: "completed", raw: { stdout: source }, content: [] }],
  }
  assert.deepEqual(Object.keys(fixtures).sort(), Object.keys(PROVIDER_DISPLAY_NAME).sort())
  for (const [provider, [name, input, output]] of Object.entries(fixtures)) {
    const tool = call(name, input)
    assert.equal(toolLine(tool, true).kind, "read", provider)
    assert.equal(toolLine(tool, true).verb, "Read", provider)
    assert.deepEqual(toolTarget(tool), { kind: "files", paths: ["src/a.rs"] }, provider)
    assert.deepEqual(toolPreview(tool, output, "", false, true), {
      kind: "read",
      path: "src/a.rs",
      startLine: 1,
      text: source,
    }, provider)
  }
})

test("commandOutputWindow preserves short output, drops broken leading lines, and marks truncation", () => {
  assert.deepEqual(commandOutputWindow("", 100, 32), { text: "", truncated: false })
  assert.deepEqual(commandOutputWindow("a\nb\n\n", 100, 32), { text: "a\nb", truncated: false })

  const manyLines = Array.from({ length: 40 }, (_, i) => `line-${i}`).join("\n")
  const byLines = commandOutputWindow(manyLines, 8192, 32)
  assert.equal(byLines.truncated, true)
  assert.equal(byLines.text.split("\n").length, 32)
  assert.equal(byLines.text.split("\n")[0], "line-8")
  assert.equal(byLines.text.split("\n").at(-1), "line-39")

  const byChars = commandOutputWindow("first-very-long-line\nsecond\nthird", 16, 32)
  assert.deepEqual(byChars, { text: "second\nthird", truncated: true })

  const singleLong = "z".repeat(100)
  const hardCut = commandOutputWindow(singleLong, 20, 32)
  assert.deepEqual(hardCut, { text: "z".repeat(20), truncated: true })
})
