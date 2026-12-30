import assert from "node:assert/strict"
import test from "node:test"

import { PROVIDER_DISPLAY_NAME } from "../src/types.ts"
import { diffRuns } from "../src/diffFence.ts"
import { toolDiff, toolLineCounts } from "../src/toolDiff.ts"
import { approvalHeadline, isImageGenerationTool, humanizeToolName, isAgentLaunchTool, runtimeActivityPrompt, runtimeActivityResult, summarizeToolCalls, toolLine, toolOutputDiff, toolSummaryPhrases, toolTarget, toolVisualKind } from "../src/toolActivity.ts"

const call = (name, input) => ({ id: "tool-1", name, input })

test("transcript command chips show the PowerShell here-string receiver, not the opener or body", () => {
  for (const [name, input, expected] of [
    ["Bash", { command: "@'\r\nprint(42)\r\n'@ | python -" }, "python -"],
    ["exec_command", { cmd: '@"\ninput\n"@|node' }, "node"],
    ["shell", { actions: [{ type: "unknown", command: "@'\ndata\n'@ | python" }] }, "python"],
    ["Bash", { command: "@'\nprivate data" }, "PowerShell here-string"],
    ["Bash", { command: "@'" }, "PowerShell here-string"],
    ["Bash", { command: "echo first\necho second" }, "echo first"],
  ]) {
    const tool = call(name, input)
    assert.deepEqual(toolTarget(tool), { kind: "command", command: expected })
    assert.equal(toolLine(tool).detail, expected)
  }
})
const preview = (name, input, output) => toolDiff(toolLine(call(name, input)).kind, input, output)

test("Claude Bash previews only the literal file body before a background test command", () => {
  const input = { command: "cd /c/repo && cat > tests/a.mjs <<'EOF'\nfirst && second\n\n$literal\nEOF\nbun test", run_in_background: true }
  assert.equal(preview("Bash", input, { content: "started" }), "+first && second\n+\n+$literal")
  assert.deepEqual(toolLineCounts(call("Bash", input)), { additions: 3, deletions: 0 })
  assert.equal(preview("Bash", input, { diff: "-old\n+new" }), "-old\n+new")
  assert.equal(preview("Bash", { cmd: 'cat > "a b" <<"END"\r\nhello\r\nEND' }, null), "+hello")
  for (const command of ["cat > a <<EOF\n$expanded\nEOF", "cat > a <<'EOF'\npartial", "cat <<'EOF'\ntext\nEOF", "cat > a <<'EOF'\ntext\nEOFextra"]) {
    assert.equal(preview("Bash", { command }, null), null)
    assert.equal(toolLineCounts(call("Bash", { command })), null)
  }
})

test("a shell write uses the same file and literal lines for the chip, counts and preview", () => {
  const command = "cd \"$USERPROFILE/.koko\"; cat > /tmp/q.py <<'E'\nimport os\nprint('$HOME; &&')\nE\npython /tmp/q.py"
  for (const [name, input, path, expected] of [
    ["Bash", { command }, "/tmp/q.py", "+import os\n+print('$HOME; &&')"],
    ["execute", { raw: { command } }, "/tmp/q.py", "+import os\n+print('$HOME; &&')"],
    ["shell", { actions: [{ type: "unknown", command }] }, "/tmp/q.py", "+import os\n+print('$HOME; &&')"],
    ["exec_command", { cmd: "cd 'a;b'\r\ncat <<-'E-O-F' >>\"a b\"\r\n\tone\r\n\t\ttwo\r\n\tE-O-F\r\nls" }, "a b", "+one\n+two"],
    ["bash", { command: "pushd dir && cat >out <<\\END\n  indented\nEND" }, "out", "+  indented"],
    ["shell", { command: "bash -lc 'cat <<\"EOF\" > a\ntext\nEOF'" }, "a", "+text"],
    ["Bash", { command: "cat >> file <<EOF\nplain\nEOF" }, "file", "+plain"],
    ["shell", { command: "cat>out<<'E'\n\nE" }, "out", "+"],
  ]) {
    const tool = call(name, input)
    const output = { content: "unrelated terminal output", exit_code: 0 }
    assert.equal(toolLine(tool).kind, "edit", JSON.stringify(input))
    assert.deepEqual(toolTarget(tool), { kind: "files", paths: [path] })
    assert.equal(preview(name, input, output), expected, JSON.stringify(input))
    assert.deepEqual(diffRuns(expected), [{ kind: "add", text: expected }])
    assert.deepEqual(toolLineCounts(tool, output), { additions: expected.split("\n").length, deletions: 0 })
  }
})

test("shell previews never attribute another command's text or an expansion to a file", () => {
  for (const command of [
    "cat > a <<EOF\n$(date)\nEOF", "cat > a <<EOF\n$x\nEOF", "cat > a <<EOF\n\\$var\nEOF",
    "cat > a <<'EOF'\ntext\nEOF   ", "cat > a <<'EOF' <<'B'\nwrong\nEOF\nother\nB",
    "cat > a <<'EOF'\nfirst\nEOF\ncat > b <<'B'\nsecond\nB",
    "cat src > a <<'EOF'\nwrong\nEOF", "cat 2> errors <<'EOF'\ntext\nEOF",
    "cat > /dev/null <<'EOF'\ntext\nEOF", "echo hi; cat > a <<'EOF'\nwrong\nEOF",
    "cat a > b; cat <<'EOF'\nwrong\nEOF", "cat > a <<'EOF'\nunfinished",
  ]) {
    assert.equal(preview("Bash", { command }, null), null, command)
    assert.equal(toolLineCounts(call("Bash", { command })), null, command)
  }
})

test("every registered provider has an edit that renders changed lines and matching counts", () => {
  const diff = "-old\n+new\n+more"
  const edit = { file_path: "a", old_string: "old", new_string: "new\nmore" }
  const changes = [{ path: "a", kind: { type: "update" }, diff }]
  const fixtures = {
    "claude-code": ["Edit", edit, { structured: { structuredPatch: [{ lines: diff.split("\n") }] } }],
    codex: ["apply_patch", { changes }, { status: "completed", changes }],
    opencode: ["edit", { filePath: "a" }, { metadata: { filediff: { file: "a", before: "old", after: "new\nmore" } } }],
    pi: ["edit", { path: "a", edits: [{ oldText: "old", newText: "new\nmore" }] }, { content: [] }],
    omp: ["edit", { input: "[a#1234]\nPUT 1.=1:\n+new\n+more" }, { details: { perFileResults: [{ path: "a", diff }] } }],
    cursor: ["edit", { title: "Edit", raw: { path: "a" } }, { diffs: [{ path: "a", old: "old", new: "new\nmore" }] }],
    antigravity: ["Edit", { file_path: "a", raw: { ReplacementChunks: [{ TargetContent: "old", ReplacementContent: "new\nmore" }] } }, "updated"],
    "grok-build": ["search_replace", { title: "Edit a", raw: edit }, { status: "completed" }],
    muse: ["MultiEdit", { file_path: "a", edits: [edit] }, "updated"],
    acp: ["edit", { title: "Edit", raw: { arguments: JSON.stringify(edit) } }, { status: "completed" }],
  }
  assert.deepEqual(Object.keys(fixtures).sort(), Object.keys(PROVIDER_DISPLAY_NAME).sort())
  for (const [provider, [name, input, output]] of Object.entries(fixtures)) {
    const tool = call(name, input)
    assert.equal(toolLine(tool).kind, "edit", provider)
    assert.deepEqual(toolTarget(tool), { kind: "files", paths: ["a"] }, provider)
    assert.ok(preview(name, input, output)?.endsWith(diff), provider)
    assert.deepEqual(toolLineCounts(tool, output), { additions: 2, deletions: 1 }, provider)
  }
})

test("saved tool calls retain counts and previews when a provider changes its wrapper", () => {
  for (const [name, input, output, expected] of [
    ["edit", { rawInput: { params: { path: "a", oldText: "x", newText: "y" } } }, null, "-x\n+y"],
    ["str_replace", { target_file: "a", old_str: "x", new_str: "y" }, null, "-x\n+y"],
    ["edit", { path: "a" }, { success: { diffString: "-x\n+y" } }, "-x\n+y"],
    ["edit", { path: "a" }, { raw: JSON.stringify({ diff: "-x\n+y" }) }, "-x\n+y"],
    ["edit", { path: "a" }, JSON.stringify({ metadata: { diff: "-x\n+y" } }), "-x\n+y"],
    ["apply_patch", { changes: [{ path: "a", unified_diff: "-x\n+y" }] }, "done", "diff a\n-x\n+y"],
    ["Bash", { command: "cd .; cat >a <<'E'\nproposed\nE" }, { diff: "-x\n+y" }, "-x\n+y"],
    ["unknown", {}, { diff: "-x\n+y" }, "-x\n+y"],
    ["unknown", {}, JSON.stringify({ diff: "-x\n+y" }), "-x\n+y"],
    ["unknown", {}, { status: "completed", changes: [{ path: "a", diff: "-x\n+y" }] }, "diff a\n-x\n+y"],
  ]) {
    assert.equal(preview(name, input, output), expected)
    assert.deepEqual(toolLineCounts(call(name, input), output), { additions: 1, deletions: 1 })
  }
  assert.deepEqual(toolLineCounts(call("edit", {}), { success: { linesAdded: 4, linesRemoved: 2 } }), { additions: 4, deletions: 2 })
  assert.deepEqual(toolLineCounts(call("write", {}), { status: "success", value: { linesCreated: 7 } }), { additions: 7, deletions: 0 })
  assert.equal(toolLineCounts(call("edit", {}), { success: { linesAdded: -1, linesRemoved: 2 } }), null)
})

test("Codex renders raw additions and removals with the same signs used for counts", () => {
  const changes = [
    { path: "a", kind: { type: "add" }, diff: "line\n- item\n" },
    { path: "b", kind: { type: "delete" }, content: "gone\n+ too\n" },
  ]
  const output = { status: "completed", changes }
  assert.equal(preview("apply_patch", {}, output), "diff a (new)\n+line\n+- item\ndiff b (deleted)\n-gone\n-+ too")
  assert.deepEqual(toolLineCounts(call("apply_patch", {}), output), { additions: 2, deletions: 2 })
  assert.equal(preview("apply_patch", { changes }, null), null)
  const content = [{ path: "c", kind: { type: "add" }, content: "+literal\n+text" }]
  assert.equal(preview("apply_patch", { changes: content }, null), "diff c (new)\n++literal\n++text")
  const partial = { status: "completed", changes: [...changes, { path: "c" }] }
  assert.equal(preview("apply_patch", { changes: changes.slice(0, 1) }, partial), null)
  assert.equal(toolLineCounts(call("apply_patch", { changes }), partial), null)
})

test("failed or ambiguous edits cannot fall through to a nested proposed change", () => {
  const input = { raw: { path: "a", old_string: "x", new_string: "y" } }
  for (const output of [
    { status: "failed", diff: "-x\n+y" }, { status: "declined" }, { status: "cancelled" },
    { isError: true }, { is_error: true }, { exit_code: 1 }, { exitCode: 1 }, { exit_status: 1 },
    JSON.stringify({ status: "failed" }),
  ]) {
    assert.equal(preview("edit", input, output), null)
    assert.equal(toolLineCounts(call("edit", input), output), null)
  }
  assert.equal(preview("edit", { ...input, replace_all: true }, null), null)
  assert.equal(toolLineCounts(call("edit", { ...input, replace_all: true })), null)
  assert.equal(preview("edit", { input: "[a]\nPUT 1.=3:\n+x" }, null), null)
  assert.equal(preview("edit", { input: "@@:a\n-x\n+y" }, null), null)
  assert.equal(preview("Edit", { Edits: [{ Path: "a", Target: "a", Replacement: "x" }, { Path: "b", Target: "b", Replacement: "y" }] }, null), null)
})

test("Claude prefers structured hunks, then falls back to Edit, MultiEdit and Write arguments", () => {
  const input = { file_path: "a", old_string: "x", new_string: "y" }
  const hunk = { oldStart: 4, oldLines: 1, newStart: 4, newLines: 1, lines: ["-x", "+y"] }
  assert.equal(preview("Edit", input, { content: "updated", structured: { structuredPatch: [hunk] } }), "@@ -4,1 +4,1 @@\n-x\n+y")
  assert.equal(preview("Edit", input, { content: "" }), "-x\n+y")
  assert.equal(preview("MultiEdit", { edits: [input, { old_string: "z", new_string: "" }] }, null), "-x\n+y\n@@\n-z")
  assert.equal(preview("Write", { file_path: "a", content: "a\nb\n" }, { content: "created" }), "+a\n+b")
})

test("Antigravity uses ACP patches first and raw replacements for text-only completions", () => {
  const input = { file_path: "a", raw: { Target: "x", Replacement: "y" } }
  const diff = "--- a\n+++ a\n@@ -15,1 +15,1 @@\n-x\n+y\n"
  assert.equal(preview("Edit", input, { output: "updated", diff }), diff)
  assert.equal(preview("Edit", input, "updated"), "-x\n+y")
  const raw = { ReplacementChunks: [{ TargetContent: "old", ReplacementContent: "new" }] }
  assert.equal(preview("Edit", { file_path: "a", raw }, "updated"), "-old\n+new")
})

test("OMP and Pi use details.diff, with named per-file patches and snapshots for OMP batches", () => {
  const diff = "@@ -1 +1 @@\n-old\n+new"
  const input = { input: "[a]\n1#AB:new" }
  assert.equal(preview("edit", input, { content: [], details: { path: "a", diff } }), diff)
  const perFileResults = [{ path: "a", diff }, { path: "b", op: "delete", diff: "", oldText: "gone\n" }]
  assert.equal(preview("edit", input, { details: { diff, perFileResults } }), "diff a\n" + diff + "\ndiff b\n-gone")
  assert.equal(preview("edit", { path: "a", oldText: "x", newText: "y" }, null), "-x\n+y")
})

test("OpenCode and Cursor handle metadata, patch text and before/after snapshots", () => {
  const patchText = "*** Begin Patch\n*** Update File: a\n@@\n-x\n+y\n*** End Patch"
  assert.equal(preview("apply_patch", { patchText }, { content: "updated" }), patchText)
  assert.equal(preview("edit", { filePath: "a", oldString: "x", newString: "y" }, { metadata: { diff: "-a\n+b" } }), "-a\n+b")
  assert.equal(preview("edit", {}, { diffs: [{ path: "a", old: "ctx\nx\nend", new: "ctx\ny\nend" }] }), "diff a\n-x\n+y")
  assert.equal(preview("Read", { content: "text" }, { details: { diff: "not an edit" } }), null)
})

test("a rebuilt preview stays single file, unambiguous and untruncated", () => {
  const multi = "*** Begin Patch\n*** Update File: a\n@@\n-x\n+y\n*** Update File: b\n@@\n-p\n+q\n*** End Patch"
  assert.equal(preview("apply_patch", { patchText: multi }, { content: "updated" }), null)
  const gitMulti = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-p\n+q"
  assert.equal(preview("apply_patch", { patch: gitMulti }, { content: "updated" }), null)
  const edits = [{ file_path: "a", old_string: "x", new_string: "y" }, { file_path: "b", old_string: "p", new_string: "q" }]
  assert.equal(preview("MultiEdit", { edits }, { content: "updated" }), null)
  assert.equal(preview("Edit", { file_path: "a", old_string: "x", new_string: "y", replace_all: true }, { content: "updated" }), null)
  assert.equal(preview("Edit", { file_path: "a", old_string: "x", new_string: "y" }, { content: "updated", truncated: true }), null)
  // One file rebuilt from the arguments still previews, and a multi-file
  // diff the provider reported in its result is not rebuilt, so it stays.
  assert.equal(preview("Edit", { file_path: "a", old_string: "x", new_string: "y" }, { content: "updated" }), "-x\n+y")
  assert.equal(preview("apply_patch", { patchText: multi }, { diff: gitMulti }), gitMulti)
})

test("completed Codex edits render as named diff runs in the work preview", () => {
  const path = "C:\\project\\src\\Transcript.tsx"
  const output = { status: "completed", changes: [
    { path, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\r\n-old\r\n+new\r\n" },
    { path: "a.ts", kind: { type: "update", move_path: "b.ts" }, diff: "@@ -1 +1 @@\n-x\n+y" },
  ] }
  assert.deepEqual(diffRuns(preview("apply_patch", { changes: output.changes }, output)), [
    { kind: "hunk", text: "diff " + path + "\n@@ -1 +1 @@" },
    { kind: "del", text: "-old" },
    { kind: "add", text: "+new" },
    { kind: "hunk", text: "diff a.ts → b.ts\n@@ -1 +1 @@" },
    { kind: "del", text: "-x" },
    { kind: "add", text: "+y" },
  ])
})

test("added and deleted files stay distinct even with empty content", () => {
  const changes = [
    { path: "empty", kind: { type: "add" }, diff: "" },
    { path: "old", kind: { type: "delete" }, diff: "-gone" },
  ]
  assert.equal(toolOutputDiff({ status: "completed", changes }), "diff empty (new)\n\ndiff old (deleted)\n-gone")
})

test("tool previews preserve existing patches and fall back for failed or incomplete results", () => {
  const diff = "diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y"
  const changes = [{ path: "a", diff }]
  assert.equal(toolOutputDiff({ diff }), diff)
  assert.equal(toolOutputDiff({ status: "completed", changes }), diff)
  assert.equal(toolOutputDiff({ status: "failed", changes, error: "conflict" }), null)
  assert.equal(toolOutputDiff({ status: "completed", changes: [...changes, { path: "b" }] }), null)
  assert.equal(toolOutputDiff({ status: "completed", changes: [] }), null)
})

test("a heredoc body never splits or relabels its command", () => {
  const heredoc = call("shell", {
    command: "cat <<$'EOF'\nit's fine && ok\nEOF",
  })
  assert.deepEqual(toolLine(heredoc, true), {
    verb: "Read",
    detail: "a file",
    mono: true,
    kind: "read",
  })

  const written = call("shell", {
    command: "cat > notes.txt <<'EOF'\nfirst && second\nEOF\ngrep -n second notes.txt",
  })
  assert.deepEqual(toolLine(written, true), {
    verb: "Edited",
    detail: "notes.txt",
    mono: true,
    kind: "edit",
  })
})

test("a PowerShell call operator labels the executable it runs", () => {
  const invoked = call("shell", { command: `&"C:\\tools\\app.exe" run` })
  const shown = toolLine(invoked, true)
  assert.equal(shown.kind, "command")
  assert.equal(shown.detail, "C:\\tools\\app.exe run")
})

test("a lookup guard labels the command it guards", () => {
  const guarded = call("shell", {
    command: "command -v git >/dev/null 2>&1 && git status",
  })
  assert.deepEqual(toolLine(guarded, true), {
    verb: "Checked",
    detail: "repository status",
    mono: true,
    kind: "read",
  })

  const afterCd = call("shell", {
    command: "cd /repo && command -v cat && cat notes.txt",
  })
  assert.deepEqual(toolLine(afterCd, true), {
    verb: "Read",
    detail: "notes.txt",
    mono: true,
    kind: "read",
  })

  const standalone = call("shell", { command: "command -v git" })
  assert.equal(toolLine(standalone, true).detail, "command -v git")
})

test("abbreviated PowerShell flags label the script they run", () => {
  const abbreviated = call("shell", { command: "pwsh -nopro -comm 'git status'" })
  assert.deepEqual(toolLine(abbreviated, true), {
    verb: "Checked",
    detail: "repository status",
    mono: true,
    kind: "read",
  })

  const ambiguous = call("shell", { command: "pwsh -co 'git status'" })
  assert.equal(toolLine(ambiguous, true).detail, "pwsh -co 'git status'")
})
const cua = (code, title) => call("mcp:cua_repl/js", { code, title })

test("Claude read calls use live and settled tense", () => {
  const read = call("Read", { file_path: "/workspace/docs/RTK.md" })
  assert.deepEqual(toolLine(read, false), {
    verb: "Reading",
    detail: "…/docs/RTK.md",
    mono: true,
    kind: "read",
  })
  assert.deepEqual(toolLine(read, true), {
    verb: "Read",
    detail: "…/docs/RTK.md",
    mono: true,
    kind: "read",
  })
})

test("Codex command actions take precedence over shell wrappers", () => {
  const read = call("shell", {
    command: `/bin/zsh -lc "sed -n '1,220p' RTK.md"`,
    actions: [
      {
        type: "read",
        command: "sed -n '1,220p' RTK.md",
        name: "RTK.md",
        path: "/workspace/RTK.md",
      },
    ],
  })
  assert.deepEqual(toolLine(read, false), {
    verb: "Reading",
    detail: "RTK.md",
    mono: true,
    kind: "read",
  })
})

test("Codex shell reads are inferred when command actions are unavailable", () => {
  const read = call("shell", {
    command: `/bin/zsh -lc "cd '/workspace' && sed -n '130,210p' apps/desktop/src/views/Transcript.tsx"`,
  })
  assert.deepEqual(toolLine(read, false), {
    verb: "Reading",
    detail: "…/views/Transcript.tsx",
    mono: true,
    kind: "read",
  })

  const livePayload = call("shell", {
    command: `/bin/zsh -lc "sed -n '1,"'$p'"' docs/architecture.md
sleep 20"`,
    actions: [{ type: "unknown", command: "sed -n '1,$p' docs/architecture.md\nsleep 20" }],
  })
  assert.deepEqual(toolLine(livePayload, false), {
    verb: "Reading",
    detail: "docs/architecture.md",
    mono: true,
    kind: "read",
  })
})

test("OpenCode, pi, omp, and Cursor input shapes normalize as file reads", () => {
  const expected = {
    verb: "Reading",
    detail: "…/docs/architecture.md",
    mono: true,
    kind: "read",
  }
  assert.deepEqual(
    toolLine(call("read", { path: "/workspace/docs/architecture.md" }), false),
    expected
  )
  assert.deepEqual(
    toolLine(
      call("read_file", { filePath: "/workspace/docs/architecture.md" }),
      false
    ),
    expected
  )
  assert.deepEqual(
    toolLine(
      call("read", {
        title: "Reading architecture.md",
        raw: { path: "/workspace/docs/architecture.md" },
      }),
      false
    ),
    expected
  )
})

test("work summaries distinguish delegation from work run by the main agent", () => {
  assert.equal(
    summarizeToolCalls([
      {
        call: call("Bash", { command: "cargo test" }),
        complete: true,
        isError: false,
      },
      {
        call: call("Agent", { description: "Inspect harness parity" }),
        complete: true,
        isError: false,
      },
    ])?.label,
    "Ran 1 command · delegated 1 task"
  )
})

test("focused agent navigation distinguishes launches from coordination calls", () => {
  assert.equal(isAgentLaunchTool(call("Agent", { prompt: "Inspect parity" })), true)
  assert.equal(isAgentLaunchTool(call("collaboration.spawn_agent", { task: "Inspect parity" })), true)
  assert.equal(isAgentLaunchTool(call("other", { title: "Task: inspect parity" })), true)
  assert.equal(isAgentLaunchTool(call("send_message_to_agent", { message: "Keep going" })), false)
  assert.equal(isAgentLaunchTool(call("wait_agent", {})), false)
})

test("focused activity keeps the full delegated prompt across provider wrappers", () => {
  const prompt = "Inspect the repository.\n\nRun the tests and report any failures."
  assert.equal(runtimeActivityPrompt(call("Agent", { description: "Test", prompt })), prompt)
  assert.equal(runtimeActivityPrompt(call("task", { raw_input: JSON.stringify({ assignment: prompt }) })), prompt)
  assert.equal(runtimeActivityPrompt(call("execute", { args: { command: "pnpm test\npnpm typecheck" } })), "pnpm test\npnpm typecheck")
})

test("focused activity prefers clean structured results over harness metadata", () => {
  const result = "Verification complete.\n\nAll checks passed."
  assert.equal(
    runtimeActivityResult({
      content: [
        { type: "text", text: result },
        { type: "text", text: "agentId: agent-7 (use SendMessage to continue)\n<usage>tokens: 1200</usage>" },
      ],
      structured: { status: "completed", content: [{ type: "text", text: result }] },
    }),
    result,
  )
  assert.equal(runtimeActivityResult({ content: "OpenCode finished" }), "OpenCode finished")
  assert.equal(runtimeActivityResult({ raw: "Cursor finished" }), "Cursor finished")
  assert.equal(runtimeActivityResult(null, "streamed result"), "streamed result")
})

test("Cursor titles remain useful when ACP marks the tool kind as other", () => {
  assert.deepEqual(
    toolLine(call("other", { title: "Reading RTK.md", raw: {} }), false),
    {
      verb: "Reading",
      detail: "RTK.md",
      mono: true,
      kind: "read",
    }
  )
  assert.deepEqual(
    toolLine(call("execute", { title: "Run cargo tests", raw: "{}" }), false),
    {
      verb: "Running",
      detail: "cargo tests",
      mono: true,
      kind: "command",
    }
  )
  assert.deepEqual(toolLine(call("other", { title: "Inspect workspace" }), false), {
    verb: "Using",
    detail: "Inspect workspace",
    mono: true,
    kind: "other",
  })
})

test("Codex search and list actions produce specific live activity", () => {
  assert.deepEqual(
    toolLine(
      call("shell", {
        actions: [
          {
            type: "search",
            query: "ToolStarted",
            path: "crates/koko-drivers",
          },
        ],
      }),
      false
    ),
    {
      verb: "Searching",
      detail: "for ToolStarted in crates/koko-drivers",
      mono: true,
      kind: "search",
    }
  )
  assert.deepEqual(
    toolLine(
      call("shell", { commandActions: [{ type: "list_files", path: "." }] }),
      false
    ),
    {
      verb: "Listing",
      detail: "current directory",
      mono: true,
      kind: "list",
    }
  )
})

test("generic commands retain a useful running label", () => {
  assert.deepEqual(
    toolLine(call("execute", { command: "cargo test --workspace" }), false),
    {
      verb: "Running",
      detail: "cargo test --workspace",
      mono: true,
      kind: "command",
    }
  )
})

test("namespaced tools get recognizable labels and icons", () => {
  const github = call("mcp__codex_apps__github__search_code", { query: "ToolStarted" })
  assert.equal(humanizeToolName(github.name), "GitHub · Search Code")
  assert.equal(toolVisualKind(github), "github")
  assert.deepEqual(toolLine(github, false), {
    verb: "Searching",
    detail: "GitHub for ToolStarted",
    mono: true,
    kind: "search",
  })

  const computer = call("mcp__cua_repl__js", { title: "Open settings" })
  assert.equal(humanizeToolName(computer.name), "Computer use")
  assert.equal(toolVisualKind(computer), "computer")
  assert.deepEqual(toolLine(computer, true), {
    verb: "Used",
    detail: "Computer use — Open settings",
    mono: false,
    kind: "other",
  })
  assert.equal(humanizeToolName("web__run"), "Web search")

  assert.deepEqual(
    toolLine(call("web__run", { search_query: [{ q: "Tauri CORS" }] }), false),
    {
      verb: "Searching",
      detail: "the web for Tauri CORS",
      mono: false,
      kind: "search",
    }
  )
})

test("settled contiguous tools collapse into a plain-language summary", () => {
  const summary = summarizeToolCalls([
    { call: call("Read", { file_path: "src/a.ts" }), complete: true, isError: false },
    { call: call("Read", { file_path: "src/a.ts" }), complete: true, isError: false },
    { call: call("Read", { file_path: "src/b.ts" }), complete: true, isError: false },
    { call: call("bash", { command: "pnpm test" }), complete: true, isError: false },
  ])
  assert.deepEqual(summary, {
    label: "Ran 1 command · read 2 files",
    visual: "read",
    entryCount: 4,
  })
  assert.equal(
    summarizeToolCalls([
      { call: call("Read", { path: "a" }), complete: false, isError: false },
      { call: call("Read", { path: "b" }), complete: true, isError: false },
    ]),
    null
  )
})

test("Codex screen-control calls read as computer use, not browser tools", () => {
  assert.equal(toolVisualKind(cua("await app.getScreenshot();", "Take one screenshot")), "computer")
  assert.equal(humanizeToolName("mcp:cua_repl/js"), "Computer use")
  assert.equal(toolLine(cua("await cua.getState();", "Capture screen state")).detail, "Computer use — Capture screen state")
  const summary = summarizeToolCalls([
    { call: cua("await cua.getState();", "Capture screen state"), complete: true, isError: false },
    { call: cua("await app.getScreenshot();", "Take one screenshot"), complete: true, isError: false },
  ])
  assert.deepEqual(summary, { label: "Used your computer 2 times", visual: "computer", entryCount: 2 })
})

test("image generation stays a deliverable without promoting inspection screenshots", () => {
  for (const name of ["imageGeneration", "image_generation", "image_gen.imagegen", "mcp__images__generate_image"]) assert.equal(isImageGenerationTool({ name }), true, name)
  for (const name of ["imageView", "view_image", "mcp__browser__screenshot", "exec_command"]) assert.equal(isImageGenerationTool({ name }), false, name)
})

test("reading an image says so, in either tense, and keeps the read kind", () => {
  for (const path of ["shots/a.png", "shots/a.JPG", "shots/a.jpeg", "shots/a.gif", "shots/a.WebP", "shots/what?.png", "shots/a#b.png"]) {
    assert.deepEqual(toolLine(call("Read", { file_path: path })), { verb: "Read image", detail: path, mono: true, kind: "read", image: true }, path)
    assert.equal(toolLine(call("Read", { file_path: path }), false).verb, "Reading image", path)
    assert.equal(toolVisualKind(call("Read", { file_path: path })), "image", path)
    assert.deepEqual(toolTarget(call("Read", { file_path: path })), { kind: "files", paths: [path] }, path)
  }
  // An svg opens as text, and an image extension in a folder name names no image.
  for (const path of ["assets/logo.svg", "shots.png/notes.ts", "src/main.ts"]) {
    assert.deepEqual(toolLine(call("Read", { file_path: path })), { verb: "Read", detail: path, mono: true, kind: "read" }, path)
  }
})

test("the image viewer tools read like an image read", () => {
  for (const name of ["imageView", "view_image"]) {
    assert.deepEqual(toolLine(call(name, { path: "/w/shots/a.png" })), { verb: "Read image", detail: "…/shots/a.png", mono: true, kind: "read", image: true }, name)
    assert.equal(toolLine(call(name, { path: "/w/shots/a.png" }), false).verb, "Reading image", name)
    assert.deepEqual(toolLine(call(name, {})), { verb: "Read", detail: "an image", mono: false, kind: "read", image: true }, name)
    assert.equal(toolLine(call(name, {}), false).verb, "Reading", name)
    assert.deepEqual(toolTarget(call(name, { path: "/w/shots/a.png" })), { kind: "files", paths: ["/w/shots/a.png"] }, name)
  }
  // Generation keeps its own row.
  assert.deepEqual(toolLine(call("image_generation", { prompt: "a cat" })), { verb: "Viewed", detail: "an image", mono: false, kind: "image" })
})

test("a settled run counts distinct images apart from files", () => {
  const settled = (name, input) => ({ call: call(name, input), complete: true, isError: false })
  assert.equal(
    summarizeToolCalls([
      settled("Read", { file_path: "src/a.ts" }),
      settled("Read", { file_path: "shots/a.png" }),
      settled("view_image", { path: "shots/a.png" }),
      settled("Read", { file_path: "shots/b.jpg" }),
    ])?.label,
    "Read 1 file · read 2 images",
  )
  assert.deepEqual(toolSummaryPhrases([settled("view_image", {}), settled("view_image", {})]), ["read 2 images"], "unnamed images count per call")
  assert.deepEqual(toolSummaryPhrases([settled("image_generation", { prompt: "a cat" })]), ["used 1 tool"], "generation summary unchanged")
})

test("Koko notes and tasks tools get their own labels, icons and summary", () => {
  const call = (name, input = {}) => ({ id: name, name, input })
  assert.equal(toolVisualKind(call("mcp__koko__koko_task_create")), "task")
  assert.equal(toolVisualKind(call("koko_note_read")), "note")
  assert.equal(toolLine(call("mcp__koko__koko_task_update", { task: "ADE-3" }), false).verb, "Updating task ADE-3")
  assert.equal(humanizeToolName("mcp__koko__koko_notes_search"), "Notes")
  const settled = (name, input) => ({ call: call(name, input), complete: true, isError: false })
  assert.equal(
    summarizeToolCalls([settled("mcp__koko__koko_notes_search", { query: "x" }), settled("mcp__koko__koko_task_read", { task: "ADE-1" }), settled("mcp__koko__koko_note_read", {})]).label,
    "Searched 1 time · read 2 notes and tasks",
  )
})

test("summaries put what changed first and join phrases with a middle dot", () => {
  const settled = (name, input) => ({ call: call(name, input), complete: true, isError: false })
  assert.equal(
    summarizeToolCalls([
      settled("Read", { file_path: "src/a.ts" }),
      settled("Grep", { pattern: "x" }),
      settled("Bash", { command: "pnpm test" }),
      settled("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }),
      settled("Read", { file_path: "src/b.ts" }),
      settled("Grep", { pattern: "y" }),
    ])?.label,
    "Edited 1 file · ran 1 command · read 2 files · searched 2 times",
  )
  assert.deepEqual(toolSummaryPhrases([settled("Grep", { pattern: "x" })]), ["searched 1 time"], "one call still counts, lower case")
  assert.deepEqual(toolSummaryPhrases([]), [])
})

test("tool targets name the files, command or query a chip shows", () => {
  assert.deepEqual(toolTarget(call("Read", { file_path: "/w/src/Hero.tsx" })), { kind: "files", paths: ["/w/src/Hero.tsx"] })
  assert.deepEqual(toolTarget(call("Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b" })), { kind: "files", paths: ["/w/a.ts"] })
  assert.deepEqual(toolTarget(call("apply_patch", { changes: [{ path: "/w/a.ts" }, { path: "/w/b.ts" }] })), { kind: "files", paths: ["/w/a.ts", "/w/b.ts"] })
  assert.deepEqual(toolTarget(call("Bash", { command: "bun test" })), { kind: "command", command: "bun test" })
  assert.deepEqual(toolTarget(call("shell", { command: `/bin/zsh -lc "pnpm typecheck"` })), { kind: "command", command: "pnpm typecheck" })
  assert.deepEqual(toolTarget(call("Bash", { command: "cat src/system.css" })), { kind: "files", paths: ["src/system.css"] }, "a reading command names its file")
  assert.deepEqual(toolTarget(call("Grep", { pattern: "chunkWork", path: "src" })), { kind: "query", query: "chunkWork", scope: "src" })
  assert.deepEqual(toolTarget(call("Bash", { command: "rg useFresh src" })), { kind: "query", query: "useFresh", scope: "src" })
  assert.deepEqual(toolTarget(call("WebSearch", { query: "gpui list" })), { kind: "query", query: "gpui list", scope: "the web" })
  assert.equal(toolTarget(call("Bash", { command: "git status" })), null, "git status keeps its own label")
  assert.equal(toolTarget(call("TodoWrite", { todos: [] })), null)
})

test("line counts of an edit skip the lines both sides share", () => {
  assert.deepEqual(toolLineCounts(call("Edit", { file_path: "a", old_string: "a\nb\nc", new_string: "a\nB\nc\nd" })), { additions: 2, deletions: 1 })
  assert.deepEqual(toolLineCounts(call("Edit", { input: { arguments: { file_path: "a", old_string: "old", new_string: "new\nline" } } })), { additions: 2, deletions: 1 })
  assert.deepEqual(toolLineCounts(call("MultiEdit", { file_path: "a", edits: [{ old_string: "x", new_string: "y" }, { old_string: "", new_string: "z\nw" }] })), { additions: 3, deletions: 1 })
  assert.deepEqual(toolLineCounts(call("Write", { file_path: "a", content: "one\ntwo\n" })), { additions: 2, deletions: 0 })
  assert.deepEqual(toolLineCounts(call("apply_patch", { changes: [{ path: "a", diff: "--- a\n+++ a\n@@\n-old\n+new\n+more\n ctx" }] })), { additions: 2, deletions: 1 })
  assert.equal(toolLineCounts(call("Read", { file_path: "a" })), null)
})

test("Grok's search_replace is an edit, not a search", () => {
  const edit = call("search_replace", { title: "Edit a", raw: { file_path: "src/a.ts", old_string: "x", new_string: "y" } })
  assert.deepEqual(toolLine(edit, true), { verb: "Edited", detail: "src/a.ts", mono: true, kind: "edit" })
})

test("every provider's edits count, from the result's diff or else the input", () => {
  const counts = (name, input, output) => {
    const found = toolLineCounts(call(name, input), output)
    return found && `+${found.additions} -${found.deletions}`
  }
  const text = [{ type: "text", text: "updated" }]
  const claude = { file_path: "a", old_string: "x", new_string: "y", replace_all: true }
  const patchText = "*** Begin Patch\n*** Update File: a\n@@\n-x\n+y\n*** Add File: b\n+p\n+q\n*** End Patch"
  for (const [label, expected, name, input, output] of [
    ["Claude: a replace-all counts every match", "+2 -2", "Edit", claude, { structured: { structuredPatch: [{ lines: ["-x", "+y"] }, { lines: [" k", "-x", "+y"] }] } }],
    ["Claude: a replace-all without a result is unknown", null, "Edit", claude, "updated"],
    ["Claude: overwriting a file", "+1 -1", "Write", { file_path: "a", content: "a\nb\nc" }, { structured: { structuredPatch: [{ lines: [" a", "-x", "+b", " c"] }] } }],
    ["Codex: an update, a new and a deleted file", "+3 -3", "apply_patch", { changes: [
      { path: "a", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-x\n+y" },
      { path: "b", kind: { type: "add" }, diff: "- item\nplain\n" },
      { path: "c", kind: { type: "delete" }, diff: "gone\n+ too\n" },
    ] }, null],
    ["OpenCode: result metadata", "+1 -2", "edit", { filePath: "a", oldString: "x", newString: "y" }, { metadata: { diff: "@@\n-x\n-x\n+y" } }],
    ["OpenCode: patch text over several files", "+3 -1", "apply_patch", { patchText }, null],
    ["Pi", "+2 -1", "edit", { path: "a", edits: [{ oldText: "x", newText: "y" }, { oldText: "k", newText: "k\nz" }] }, { content: text }],
    ["OMP: result diff", "+1 -1", "edit", { input: "[a#1A2B]\nPUT 3.=9:\n+y" }, { content: text, details: { diff: " 2|k\n-3|x\n+3|y" } }],
    ["OMP: line ranges when the result has no diff", "+4 -5", "edit", { input: "*** Begin Patch\n[a#1A2B]\nPUT 3.=5:\n+y\n+- z\nPUT >8:\n+n\nPUT <2:\n+\nCUT 11.=12\n*** End Patch" }, text],
    ["OMP: a whole block has no known size", null, "edit", { input: "[a#1A2B]\nPUT 3*:\n+y" }, text],
    ["OMP: anchored lines are unknown until the result", null, "edit", { input: "@@:a\nk\ny" }, null],
    ["Antigravity", "+2 -1", "Edit", { file_path: "a", raw: { Path: "a", Target: "x\n", Replacement: "y\nz\n" } }, "updated"],
    ["Antigravity: several edits", "+2 -2", "Edit", { file_path: "a", raw: { Edits: [{ Target: "x", Replacement: "y" }, { Target: "p", Replacement: "q" }] } }, "updated"],
    ["Antigravity: a replaced span reported whole", "+1 -0", "Edit", { file_path: "a", raw: {} }, { diff: "-a\n-b\n+a\n+n\n+b" }],
    ["Antigravity: a new file", "+2 -0", "Write", { file_path: "a", raw: { Path: "a", Content: "x\ny\n" } }, "created"],
    ["Cursor ACP: file snapshots", "+2 -1", "edit", { title: "Edit", raw: null }, { diffs: [{ path: "a", old: "k\nx\nm\nz", new: "k\ny\nm\nn\nz" }] }],
    ["Cursor SDK: result diff", "+1 -1", "edit", { path: "a" }, { status: "success", value: { diffString: "--- a\n+++ a\n@@ -1 +1 @@\n-x\n+y" } }],
    ["Cursor SDK: a new file", "+2 -0", "write", { path: "a", fileText: "x\ny" }, { status: "success", value: { linesCreated: 2 } }],
    ["Grok", "+2 -1", "search_replace", { title: "Edit a", raw: { file_path: "a", old_string: "x", new_string: "y\nz" } }, null],
    ["a nested copy of the same edit counts once", "+2 -1", "edit", { old_string: "x", new_string: "y\nz", raw: { old_string: "x", new_string: "y\nz" } }, null],
    ["a truncated result falls back to the input", "+1 -1", "Edit", { file_path: "a", old_string: "x", new_string: "y" }, { truncated: true, diff: "-x" }],
    ["changed lines that look like file headers", "+1 -1", "edit", {}, { diff: "@@ -1 +1 @@\n--- note\n+++ note 2" }],
  ])
    assert.equal(counts(name, input, output), expected, label)
})

test("an ACP request's locations name its files", () => {
  const edit = call("edit", { title: "Edit file", raw: { content: "x" }, locations: [{ path: "/repo/src/main.rs", line: 3 }] })
  assert.deepEqual(toolLine(edit, false), { verb: "Editing", detail: "…/src/main.rs", mono: true, kind: "edit" })
  const read = call("read", { title: "", raw: null, locations: [{ path: "src/lib.rs" }] })
  assert.equal(toolLine(read, true).detail, "src/lib.rs")
})

test("deletes and moves name their paths", () => {
  const del = call("delete", { title: "", raw: null, locations: [{ path: "/repo/old.rs" }] })
  assert.deepEqual(toolLine(del, true), { verb: "Deleted", detail: "repo/old.rs", mono: true, kind: "delete" })
  const move = call("move", { title: "", raw: { from: "/repo/a.rs", to: "/repo/b.rs" }, locations: [{ path: "/repo/a.rs" }] })
  assert.deepEqual(toolLine(move, false), { verb: "Moving", detail: "repo/a.rs → repo/b.rs", mono: true, kind: "move" })
  // A symbol rename is not a file move.
  assert.equal(toolLine(call("renameSymbol", { path: "/repo/a.rs" }), true).kind, "other")
})

test("locations name the target of a write and the chip target of a delete", () => {
  const write = call("write", { title: "", raw: { content: "x" }, locations: [{ path: "/repo/new.rs" }] })
  assert.equal(toolLine(write, false).detail, "repo/new.rs")
  assert.deepEqual(toolTarget(call("delete", { locations: [{ path: "/repo/old.rs" }] })), { kind: "files", paths: ["/repo/old.rs"] })
  assert.deepEqual(toolTarget(call("edit", { locations: [{ path: "/repo/a.rs" }] })), { kind: "files", paths: ["/repo/a.rs"] })
})

test("an approval headline asks the question, by kind and file count", () => {
  assert.equal(approvalHeadline(call("Bash", { command: "bun test" })), "Run a command?")
  assert.equal(approvalHeadline(call("Edit", { file_path: "a.ts", old_string: "x", new_string: "y" })), "Edit a file?")
  assert.equal(
    approvalHeadline(call("apply_patch", { changes: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] })),
    "Edit 3 files?",
  )
  assert.equal(
    approvalHeadline(call("apply_patch", { patch: "*** Begin Patch\n*** Update File: a.ts\n*** Add File: b.ts\n*** End Patch" })),
    "Edit 2 files?",
  )
  assert.equal(approvalHeadline(call("MultiEdit", { file_path: "a.ts", edits: [{}, {}] })), "Edit a file?")
  assert.equal(approvalHeadline(call("Write", { file_path: "new.ts", content: "x" })), "Create a file?")
  assert.equal(approvalHeadline(call("Read", { file_path: "a.ts" })), "Read a file?")
  assert.equal(approvalHeadline(call("delete", { locations: [{ path: "a" }, { path: "b" }] })), "Delete 2 files?")
  assert.equal(approvalHeadline(call("move", { from: "a.ts", to: "b.ts" })), "Move a file?")
  assert.equal(approvalHeadline(call("Grep", { pattern: "x", path: "src" })), "Search your files?")
  assert.equal(approvalHeadline(call("WebSearch", { query: "koko" })), "Search the web?")
  assert.equal(approvalHeadline(call("WebFetch", { url: "https://example.com" })), "Open a web page?")
  assert.equal(approvalHeadline(call("Task", { description: "look", prompt: "look" })), "Start another agent?")
  assert.equal(approvalHeadline(call("TodoWrite", { todos: [] })), "Update the plan?")
  assert.equal(approvalHeadline(call("TaskCreate", { subject: "Read the code" })), "Update the plan?")
  assert.notEqual(approvalHeadline(call("mcp__koko__koko_task_create", { title: "Read the code" })), "Update the plan?", "a board task is not the agent's plan")
  assert.equal(approvalHeadline(call("ExitPlanMode", { plan: "do it" })), "Start implementing this plan?")
  assert.equal(approvalHeadline(call("image_generation", { prompt: "a cat" })), "Create an image?")
})

test("an approval headline never understates the action", () => {
  // A shell call stays a command however benign its first word looks.
  assert.equal(approvalHeadline(call("Bash", { command: "cat a.ts" })), "Run a command?")
  assert.equal(approvalHeadline(call("Bash", { command: "grep -r x src" })), "Run a command?")
  // A grant riding along keeps the generic headline; the body carries it.
  assert.equal(approvalHeadline(call("apply_patch", { changes: [{ path: "a" }], grant_root: "/elsewhere" })), "Approval needed")
  assert.equal(approvalHeadline(call("command_execution", { network: { host: "example.com" } })), "Approval needed")
  // Following up with an agent is not starting one.
  assert.equal(approvalHeadline(call("send_message_to_agent", { message: "hi" })), "Approval needed")
  // Unknown kinds keep the generic headline.
  assert.equal(approvalHeadline(call("some_new_tool", { whatever: true })), "Approval needed")
  assert.equal(approvalHeadline(call("mcp__server__do_thing", {})), "Approval needed")
})

test("a permission grant and a connector name what they allow", () => {
  assert.equal(approvalHeadline(call("permission", { permission: "bash", patterns: ["git *"] })), "Run commands?")
  assert.equal(approvalHeadline(call("permission", { permission: "edit", patterns: ["src/*"] })), "Edit files?")
  assert.equal(approvalHeadline(call("permission", { permission: "external_directory", patterns: ["/tmp/*"] })), "Allow access outside the workspace?")
  assert.equal(approvalHeadline(call("permission", { permission: "mystery" })), "Approval needed")
  assert.equal(
    approvalHeadline(call("mcp_elicitation", {}), { connector: "Computer Use", app: "Notes" }),
    "Allow Computer Use to use Notes?",
  )
  assert.equal(approvalHeadline(call("mcp_elicitation", {}), { connector: "Computer Use", app: null }), "Allow Computer Use?")
  assert.equal(approvalHeadline(call("mcp_elicitation", {}), { connector: "This tool", app: "Notes" }), "Allow this tool to use Notes?")
})

test("a harness skill tool names the skill it loads", () => {
  for (const [name, input] of [["Skill", { skill: "pr-review", args: "123" }], ["skill", { name: "pr-review" }], ["mcp__host__use_skill", { skill_name: "pr-review" }]]) {
    assert.deepEqual(toolLine(call(name, input), true), { verb: "Used skill", detail: "pr-review", mono: false, kind: "other" }, name)
    assert.equal(toolLine(call(name, input), false).verb, "Using skill", name)
  }
  assert.equal(toolLine(call("Skill", {}), true).detail, "Skill")
})

test("patch targets come from the arguments even when the tool failed", () => {
  const input = '[src/a.ts#1a2b]\r\n+[[body]]\r\n["src/with space.ts"]\r\n[src/a.ts#ABCD]'
  assert.deepEqual(toolTarget(call("edit", { input })), { kind: "files", paths: ["src/a.ts", "src/with space.ts"] })
  assert.deepEqual(toolTarget(call("apply_patch", { input: "*** Begin Patch\n*** Update File: a#1234\n*** End Patch" })), { kind: "files", paths: ["a#1234"] })
  assert.equal(toolTarget(call("write", { input })), null)
  assert.equal(toolTarget(call("edit", { input: "text\n[body]" })), null)
})

test("timed and priority wrapped commands name the wrapped program", () => {
  const wrapped = [
    "time bun test",
    "time -p bun test",
    "time --verbose bun test",
    "time -f '%e seconds' bun test",
    "time --format=%e bun test",
    "time -o timing.txt bun test",
    "time >timing.txt bun test",
    "time 2> timing.txt bun test",
    "/usr/bin/time bun test",
    "nice bun test",
    "nice -n 5 bun test",
    "nice -n5 bun test",
    "nice --adjustment=-5 bun test",
    "nice -5 bun test",
    "time nice -n 5 bun test",
    "nice time -p bun test",
    "time sudo bun test",
  ]
  for (const command of wrapped) {
    const expected = command.includes("sudo") ? "sudo bun test" : "bun test"
    assert.equal(toolLine(call("Bash", { command }), false).detail, expected, command)
    assert.deepEqual(toolTarget(call("Bash", { command })), { kind: "command", command: expected }, command)
  }
  assert.deepEqual(toolTarget(call("Bash", { command: "cd /repo && time bun test" })), { kind: "command", command: "cd /repo && bun test" })
  // Kind follows the program, so a timed read or search counts as one.
  assert.deepEqual(toolLine(call("Bash", { command: "time cat src/a.ts" }), false), { verb: "Reading", detail: "src/a.ts", mono: true, kind: "read" })
  assert.equal(toolLine(call("Bash", { command: "nice rg useFresh" }), false).kind, "search")
  assert.equal(toolLine(call("Bash", { command: "time git status" }), false).detail, "repository status")
  assert.equal(toolLine(call("Bash", { command: "sudo time cat src/a.ts" }), false).kind, "read")
})

test("an unrecognized wrapper keeps today's label exactly", () => {
  for (const command of [
    "time",
    "time -p",
    "time --bogus bun test",
    "time -f",
    "time FOO=bar bun test",
    "nice",
    "nice -n soon bun test",
    "nice --bogus bun test",
    "time nice --bogus bun test",
  ]) {
    assert.equal(toolLine(call("Bash", { command }), false).detail, command, command)
    assert.deepEqual(toolTarget(call("Bash", { command })), { kind: "command", command }, command)
  }
})

test("a search limited to a file pattern names the pattern when there is no folder", () => {
  assert.equal(toolLine(call("Grep", { pattern: "useFresh", glob: "**/*.ts" }), false).detail, "for useFresh in **/*.ts")
  assert.equal(toolLine(call("grep", { pattern: "useFresh", include: "*.ts" }), false).detail, "for useFresh in *.ts")
  assert.deepEqual(toolTarget(call("Grep", { pattern: "useFresh", glob: "**/*.ts" })), { kind: "query", query: "useFresh", scope: "**/*.ts" })
  assert.deepEqual(toolTarget(call("grep", { pattern: "useFresh", include: "*.ts" })), { kind: "query", query: "useFresh", scope: "*.ts" })
  // A folder wins over the pattern.
  assert.equal(toolLine(call("Grep", { pattern: "useFresh", path: "src", glob: "*.ts" }), false).detail, "for useFresh in src")
  assert.deepEqual(toolTarget(call("Grep", { pattern: "useFresh", path: "src", glob: "*.ts" })), { kind: "query", query: "useFresh", scope: "src" })
  assert.deepEqual(toolTarget(call("Grep", { pattern: "useFresh" })), { kind: "query", query: "useFresh" })
  // Shell searches read the glob flag the same way.
  for (const command of ["rg -g '*.ts' useFresh", "rg -g'*.ts' useFresh", "rg --glob '*.ts' useFresh", "rg --glob=*.ts useFresh"]) {
    assert.equal(toolLine(call("Bash", { command }), false).detail, "for useFresh in *.ts", command)
    assert.deepEqual(toolTarget(call("Bash", { command })), { kind: "query", query: "useFresh", scope: "*.ts" }, command)
  }
  assert.deepEqual(toolTarget(call("Bash", { command: "rg -g '*.ts' useFresh src" })), { kind: "query", query: "useFresh", scope: "src" })
  assert.equal(toolLine(call("Bash", { command: "rg useFresh" }), false).detail, "for useFresh")
})

test("git activity labels only standalone git invocations across shells and wrappers", () => {
  for (const command of [
    "git diff",
    "git -C repo diff",
    "git --no-pager diff",
    "git -c color.ui=always diff",
    "git.exe diff -- src/a.ts",
    "cd /repo && git diff",
    "cd /repo; git diff",
    "Set-Location 'C:\\repo'; git diff",
    "Push-Location dir; git diff",
    'cmd /c "git diff"',
    'cmd.exe /d /s /c "cd /d C:\\repo && git diff"',
    "command -v git >/dev/null 2>&1 && git diff",
  ]) {
    assert.deepEqual(toolLine(call("Bash", { command }), true), {
      verb: "Reviewed",
      detail: "changes",
      mono: true,
      kind: "read",
    }, command)
  }
  assert.deepEqual(toolLine(call("run_command", { CommandLine: "git diff" }), false), {
    verb: "Reviewing",
    detail: "changes",
    mono: true,
    kind: "read",
  })
  assert.deepEqual(toolLine(call("run_command", { commandLine: "git diff" }), true), {
    verb: "Reviewed",
    detail: "changes",
    mono: true,
    kind: "read",
  })
  assert.deepEqual(toolLine(call("run_command", { command_line: "git diff" }), true), {
    verb: "Reviewed",
    detail: "changes",
    mono: true,
    kind: "read",
  })
  assert.equal(toolVisualKind(call("Bash", { command: "Set-Location C:\\repo; git.exe diff" })), "github")

  for (const command of [
    "cd /repo; git diff -- src/a.ts; git log --oneline -6",
    "git status && echo hi",
    "git diff | head -n 20",
    "git diff > out.patch",
  ]) {
    const shown = toolLine(call("Bash", { command }), true)
    assert.equal(shown.kind, "command", command)
    assert.notEqual(shown.verb, "Reviewed", command)
    assert.notEqual(shown.verb, "Checked", command)
  }
})

test("git show blob, grep, ls-files, and ls-tree route to read, search, and list activities", () => {
  const blobCall = call("Bash", { command: "git show origin/main:crates/koko-drivers/src/antigravity/tools.rs" })
  const blobLine = toolLine(blobCall, true)
  assert.equal(blobLine.kind, "read")
  assert.equal(blobLine.verb, "Read")
  assert.equal(blobLine.mono, true)
  assert.deepEqual(toolTarget(blobCall), { kind: "files", paths: ["crates/koko-drivers/src/antigravity/tools.rs"] })
  assert.deepEqual(toolTarget(call("Bash", { command: "cd /repo && git show HEAD~1:src/a.ts" })), { kind: "files", paths: ["src/a.ts"] })
  assert.deepEqual(toolLine(call("Bash", { command: "git show abc123" }), true), { verb: "Read", detail: "Git history", mono: true, kind: "read" })

  for (const [command, detail, target] of [
    ['git grep -n "Reviewed changes" -- apps/gpuix', "for Reviewed changes in apps/gpuix", { kind: "query", query: "Reviewed changes", scope: "apps/gpuix" }],
    ['git grep -n -e "foo" src/', "for foo in src", { kind: "query", query: "foo", scope: "src/" }],
    ["git grep -n --regexp=bar src/", "for bar in src", { kind: "query", query: "bar", scope: "src/" }],
    ['cd /repo && git grep -n "foo"', "for foo", { kind: "query", query: "foo" }],
  ]) {
    const c = call("Bash", { command })
    const shown = toolLine(c, true)
    assert.equal(shown.kind, "search", command)
    assert.equal(shown.detail, detail, command)
    assert.deepEqual(toolTarget(c), target, command)
  }

  for (const [command, detail] of [
    ["git ls-files", "repository files"],
    ["git ls-files apps/gpuix", "apps/gpuix"],
    ["git ls-tree --name-only origin/main crates/koko-drivers/src/", "…/koko-drivers/src"],
    ["git ls-tree -r --name-only origin/main", "repository files"],
    ["git ls-tree -r --name-only origin/main:apps/gpuix", "apps/gpuix"],
  ]) {
    const shown = toolLine(call("Bash", { command }), true)
    assert.equal(shown.kind, "list", command)
    assert.equal(shown.detail, detail, command)
  }

  for (const command of [
    "git ls-tree origin/main",
    "git ls-files -s",
    "git ls-files --format='%(path)'",
    "git ls-tree --name-only -z origin/main",
    "git commit -m fix",
    "git push origin main",
    "git fetch origin",
    "git merge main",
    "git checkout -b feat",
    "git worktree list",
    "git branch -a",
  ]) {
    assert.equal(toolLine(call("Bash", { command }), true).kind, "command", command)
  }
})

test("Antigravity swarm tools render clean verbs without raw fallback labels", () => {
  assert.deepEqual(
    toolLine(call("swarm", { action: "add", name: "worker-a", model: "gemini" }), true),
    { verb: "Added worker", detail: "worker-a (gemini)", mono: false, kind: "delegate" },
  )
  assert.deepEqual(
    toolLine(call("swarm", { action: "title", title: "API migration" }), false),
    { verb: "Naming swarm", detail: "API migration", mono: false, kind: "other" },
  )
  assert.deepEqual(
    toolLine(call("swarm", { action: "status" }), true),
    { verb: "Checked", detail: "swarm status", mono: false, kind: "read" },
  )
  assert.deepEqual(
    toolLine(call("swarm", { action: "models" }), true),
    { verb: "Checked", detail: "swarm models", mono: false, kind: "read" },
  )
  assert.deepEqual(
    toolLine(call("swarm", { action: "model", name: "worker-a", model: "pro" }), true),
    { verb: "Switched model", detail: "worker-a to pro", mono: false, kind: "other" },
  )
  assert.deepEqual(
    toolLine(call("swarm", { action: "kill", name: "worker-a" }), true),
    { verb: "Stopped worker", detail: "worker-a", mono: false, kind: "other" },
  )
  assert.deepEqual(
    toolLine(call("swarm", { action: "channel", name: "frontend" }), true),
    { verb: "Updated channel", detail: "#frontend", mono: false, kind: "other" },
  )
  assert.deepEqual(
    toolLine(call("swarm_wait", {}), false),
    { verb: "Waiting on", detail: "swarm board", mono: false, kind: "read" },
  )
  assert.deepEqual(
    toolLine(call("post_message", { channel: "#backend" }), true),
    { verb: "Posted to", detail: "#backend", mono: false, kind: "other" },
  )
  assert.deepEqual(
    toolLine(call("read_board", { channel: "backend" }), true),
    { verb: "Read", detail: "#backend", mono: false, kind: "read" },
  )
})

test("project memory calls say what they did", () => {
  const memory = (input, complete = true) => toolLine(call("mcp__koko__koko_project_memory", input), complete)
  assert.deepEqual(memory({ action: "search", query: "cart cache" }), { verb: "Searched project memory", detail: "cart cache", mono: false, kind: "other" })
  assert.equal(memory({ action: "save", title: "Use Redis" }, false).verb, "Saving to project memory")
  assert.equal(memory({ action: "read", id: 3 }).verb, "Read project memory")
  assert.equal(memory({ action: "constructor" }).verb, "Read project memory")
})
