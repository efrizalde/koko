import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const { seedFromGet, applyEvent, buildWorkHierarchy, emptyThreadState, groupTurns, createTurnGrouper, shouldRevealLiveText } = await import(
  "../src/transcript.ts"
)

const T = "turn-1"
const AT = "2026-09-03T00:00:00Z"
const USAGE = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
const ROOT = { kind: "root" }
const agentOrigin = (taskId, providerThreadId = null) => ({
  kind: "agent",
  task_id: taskId,
  provider_thread_id: providerThreadId,
})
const readTool = (id) => ({ id, name: "Read", input: {}, parent_id: null })
const runtimeTask = (id, overrides = {}) => ({
  id,
  thread_id: "thread-1",
  origin_turn_id: T,
  kind: "agent",
  status: "running",
  title: "Subagent",
  detail: null,
  provider_type: "sub_agent",
  parent_id: null,
  tool_call_id: null,
  provider_thread_id: id,
  model: null,
  effort: null,
  backgrounded: true,
  last_tool_name: null,
  usage: null,
  stats: {},
  capabilities: { stop: true, background: false },
  started_at: AT,
  updated_at: AT,
  completed_at: null,
  ...overrides,
})

// Fold a list of event payloads through the real reducer, assigning sequence.
function fold(payloads) {
  let state = emptyThreadState()
  payloads.forEach((payload, i) => {
    state = applyEvent(state, { seq: i + 1, turn_id: T, at: AT, ...payload })
  })
  return state
}

const start = { kind: "turn_started", message_id: "u1", message: { parts: [{ type: "text", text: "hi" }] } }
const done = { kind: "turn_completed", stop_reason: "completed", usage: USAGE, cost_usd: null, duration_ms: 5 }

test("stopping a tagged Pal clears only its own waiting card", () => {
  const state = fold([
    { kind: "pal_consultation_started", consultation_id: "writer", source_message_id: T, lane_thread_id: "lane1" },
    { kind: "user_input_requested", approval: { id: "writer-q", thread_id: "lane1" } },
    { kind: "user_input_requested", approval: { id: "reviewer-q", thread_id: "lane2" } },
    { kind: "approval_requested", approval: { id: "main", thread_id: "source" } },
    { kind: "async_questions_requested", request: { id: "pal:writer:1", questions: [] } },
    { kind: "async_questions_requested", request: { id: "pal:reviewer:1", questions: [] } },
    { kind: "pal_consultation_completed", consultation_id: "writer", status: "stopped", text: "" },
  ])
  assert.deepEqual(state.pendingApprovals.map(a => a.id), ["reviewer-q", "main"])
  assert.deepEqual(state.pendingQuestions.map(q => q.id), ["pal:reviewer:1"])
})

test("tagged replies settle after a mirrored card, visual or async answer", () => {
  for (const event of [
    { kind: "user_input_requested", approval: { id: "q", thread_id: "lane1" } },
    { kind: "html_published", visual: { id: "v", title: "Preview" } },
    { kind: "async_questions_answered", message_id: "a", request_id: "pal:writer:q", message: { parts: [] } },
  ]) {
    const state = fold([
      { kind: "pal_mention_sent", message_id: T, message: { parts: [] }, pal_mentions: [{ pal_id: "p" }] },
      { kind: "pal_consultation_started", consultation_id: "writer", source_message_id: T, lane_thread_id: "lane1" },
      event,
      { kind: "pal_consultation_completed", consultation_id: "writer", status: "completed", text: "Done" },
    ])
    assert.equal(groupTurns(state.blocks).at(-1).running, false, event.kind)
  }
})

test("seeded tool rows preserve omitted outputs until a later fetch fills them", () => {
  const state = seedFromGet({
    thread: { id: "t", last_seq: 2 },
    transcript: [
      { role: "user", id: "u1", turn_id: T, seq: 1, message: { parts: [{ type: "text", text: "hi" }] }, at: AT },
      { role: "tool_call", turn_id: T, seq: 2, origin: ROOT, call: readTool("read-1"), output_omitted: true, is_error: false, complete: true, at: AT },
    ],
    pending_approvals: [],
  })
  assert.equal(state.blocks[1].kind, "tool")
  assert.equal(state.blocks[1].outputOmitted, true)
  assert.equal(state.blocks[1].output, null)
  assert.equal(state.blocks[1].complete, true)
})

test("one message preserves its live segments around a tool, then rejoins only after settlement", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Let me look. ", origin: ROOT },
    { kind: "tool_call_started", call: readTool("read-1"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "read-1", output: null, is_error: false },
    { kind: "assistant_text_delta", message_id: "m1", delta: "Here is the answer.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "Let me look. Here is the answer.", thinking: null, origin: ROOT },
    done,
  ])
  const [group] = groupTurns(state.blocks)

  assert.deepEqual(
    state.blocks.filter((block) => block.kind !== "user" && block.kind !== "turn_end").map((block) =>
      block.kind === "assistant"
        ? `assistant:${block.segment}:${block.seq}:${block.text}`
        : `tool:${block.seq}:${block.call.id}`,
    ),
    [
      "assistant:0:2:Let me look. ",
      "tool:3:read-1",
      "assistant:1:5:Here is the answer.",
    ],
  )
  assert.equal(group.answer?.text, "Let me look. Here is the answer.")
  assert.deepEqual(
    group.work.map((b) => (b.kind === "tool" ? `tool:${b.call.id}` : b.kind)),
    ["tool:read-1"],
  )
})

test("completion-only text after a tool opens a new sequence row", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "I will inspect. ", origin: ROOT },
    { kind: "tool_call_started", call: readTool("read-1"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "read-1", output: null, is_error: false },
    { kind: "assistant_message_completed", message_id: "m1", text: "I will inspect. Found it.", thinking: null, origin: ROOT },
  ])

  assert.deepEqual(
    state.blocks.filter((block) => block.kind === "assistant").map((block) => `${block.segment}:${block.seq}:${block.text}`),
    ["0:2:I will inspect. ", "1:5:Found it."],
  )
})

test("canonical completion corrections preserve astral Unicode boundaries across segments", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Prefix \ud83d", origin: ROOT },
    { kind: "tool_call_started", call: readTool("unicode-boundary"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "unicode-boundary", output: null, is_error: false },
    { kind: "assistant_text_delta", message_id: "m1", delta: "\ude00old", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "Prefix \ud83d\ude01new", thinking: null, origin: ROOT },
  ])

  const pieces = state.blocks.filter((block) => block.kind === "assistant").map((block) => block.text)
  assert.equal(pieces.join(""), "Prefix \ud83d\ude01new")
  assert.deepEqual(pieces, ["Prefix \ud83d\ude01new", ""])
})

test("an earlier separate message stays muted work; the final message is the answer", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Let me check the files.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "Let me check the files.", thinking: null, origin: ROOT },
    { kind: "tool_call_started", call: readTool("read-1"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "read-1", output: null, is_error: false },
    { kind: "assistant_text_delta", message_id: "m2", delta: "Found it.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m2", text: "Found it.", thinking: null, origin: ROOT },
    done,
  ])
  const [group] = groupTurns(state.blocks)

  assert.equal(group.answer?.text, "Found it.")
  assert.deepEqual(
    group.work.map((b) => (b.kind === "assistant" ? `assistant:${b.text}` : `tool:${b.call.id}`)),
    ["assistant:Let me check the files.", "tool:read-1"],
  )
})


test("a late subagent report opens its own response segment after the settled turn", () => {
  const finalText = "Both subagents are back — this is the final answer."
  const events = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/claude-background-continuation.json", import.meta.url), "utf8"))
  let state = emptyThreadState()
  for (const event of events) state = applyEvent(state, event)
  const groups = groupTurns(state.blocks)

  assert.equal(groups.length, 2)
  assert.equal(groups[0].answer?.text, "Holding for the last agent.")
  assert.equal(groups[0].end.durationMs, 85000)
  assert.equal(groups[1].continuation, true)
  assert.equal(groups[1].running, true)
  assert.equal(groups[1].startedAt, "2026-09-04T16:18:18Z", "elapsed counts from the report, not the prompt")
  assert.deepEqual(
    groups[1].work.filter((block) => block.kind === "assistant").map((block) => block.text),
    [finalText],
  )
})

test("reasoning splits into a work row and out of the answer", () => {
  const state = fold([
    start,
    { kind: "assistant_thinking_delta", message_id: "m1", delta: "I should inspect first.", origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m1", delta: "Here is the answer.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "Here is the answer.", thinking: "I should inspect first.", origin: ROOT },
    done,
  ])
  const [group] = groupTurns(state.blocks)

  assert.equal(group.answer?.text, "Here is the answer.")
  assert.equal(group.answer?.thinking, "")
  const reasoning = group.work.find((b) => b.kind === "assistant")
  assert.equal(reasoning?.text, "")
  assert.equal(reasoning?.thinking, "I should inspect first.")
})

test("reasoning stops being live when the provider closes it, before any text", () => {
  const thinking = { kind: "assistant_thinking_delta", message_id: "m1", delta: "Plan the steps.", origin: ROOT }
  const closed = { kind: "assistant_thinking_completed", message_id: "m1", origin: ROOT }
  const live = (events) => groupTurns(fold([start, ...events]).blocks)[0].liveThinkingId

  assert.equal(live([thinking]), "m1#0")
  assert.equal(live([thinking, closed]), null)
  // More reasoning in the same open segment makes it live again.
  assert.equal(live([thinking, closed, { ...thinking, delta: " Then check." }]), "m1#0")
  // A hydrated page carries the same state.
  const hydrated = seedFromGet({
    thread: { id: "t", last_seq: 2 },
    transcript: [{ role: "assistant", id: "m1", turn_id: T, seq: 2, origin: ROOT, segment: 0, text: "", thinking: "Plan.", thinking_complete: true, at: AT, complete: false }],
    pending_approvals: [],
  })
  assert.equal(hydrated.blocks[0].thinkingComplete, true)
})

test("a live turn keeps assistant narration in place and exposes no final answer", () => {
  const state = fold([start, { kind: "assistant_text_delta", message_id: "m1", delta: "Streaming answer so far", origin: ROOT }])
  const [group] = groupTurns(state.blocks)

  assert.equal(group.running, true)
  assert.equal(group.answer, null)
  assert.equal(group.liveTextId, "m1#0")
  assert.deepEqual(group.work.filter((block) => block.kind === "assistant").map((block) => block.text), ["Streaming answer so far"])
})

test("main narration, root tools, subagents, child tools, and later narration keep one stable order", () => {
  const agentCall = { ...readTool("agent-1"), name: "Agent" }
  const childCall = { ...readTool("child-read"), parent_id: "agent-1" }
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "I will inspect first.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "I will inspect first.", thinking: null, origin: ROOT },
    { kind: "tool_call_started", call: readTool("root-read"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "root-read", output: null, is_error: false },
    { kind: "tool_call_started", call: agentCall, origin: ROOT },
    { kind: "runtime_task_started", task: runtimeTask("agent-task", { tool_call_id: "agent-1" }) },
    { kind: "tool_call_started", call: childCall, origin: agentOrigin("agent-task", "provider-child") },
    { kind: "tool_call_completed", tool_call_id: "child-read", output: null, is_error: false },
    { kind: "runtime_task_started", task: runtimeTask("native-agent") },
    { kind: "assistant_text_delta", message_id: "m2", delta: "The agents are still working.", origin: ROOT },
  ])
  const [group] = groupTurns(state.blocks)
  const hierarchy = buildWorkHierarchy(group.work)

  assert.equal(group.answer, null)
  assert.equal(group.liveTextId, "m2#0")
  assert.deepEqual(
    hierarchy.roots.map((block) =>
      block.kind === "assistant"
        ? `assistant:${block.text}`
        : block.kind === "tool"
          ? `tool:${block.call.id}`
          : block.kind === "runtime_task"
            ? `task:${block.task.id}`
            : block.kind,
    ),
    [
      "assistant:I will inspect first.",
      "tool:root-read",
      "tool:agent-1",
      "task:native-agent",
      "assistant:The agents are still working.",
    ],
  )
  assert.deepEqual(hierarchy.childrenByParent.get("agent-1")?.map((block) => block.call.id), ["child-read"])
})

test("runtime task progress updates its launch row without moving it", () => {
  const state = fold([
    start,
    { kind: "runtime_task_started", task: runtimeTask("native-agent") },
    { kind: "tool_call_started", call: readTool("root-read"), origin: ROOT },
    {
      kind: "runtime_task_updated",
      task: runtimeTask("native-agent", {
        status: "waiting",
        detail: "Waiting for another agent",
        updated_at: "2026-09-03T00:00:05Z",
      }),
    },
  ])
  const taskBlock = state.blocks.find((block) => block.kind === "runtime_task")

  assert.equal(taskBlock?.seq, 2)
  assert.equal(taskBlock?.task.updated_seq, 4)
  assert.equal(taskBlock?.task.status, "waiting")
  assert.deepEqual(
    state.blocks.filter((block) => block.kind !== "user").map((block) => block.kind),
    ["runtime_task", "tool"],
  )
})

test("agent-owned assistant chatter never enters the root transcript", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "child-m1", delta: "child progress", origin: agentOrigin("agent-task") },
    { kind: "assistant_message_completed", message_id: "child-m1", text: "child progress", thinking: null, origin: agentOrigin("agent-task") },
    { kind: "assistant_text_delta", message_id: "root-m1", delta: "root progress", origin: ROOT },
  ])

  assert.deepEqual(
    state.blocks.filter((block) => block.kind === "assistant").map((block) => block.text),
    ["root progress"],
  )
})

test("captured Codex mixed turn matches the live reducer and stable hierarchy", () => {
  const events = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/codex-mixed-agent-turn.json", import.meta.url), "utf8"))
  let state = emptyThreadState()
  for (const event of events) state = applyEvent(state, event)

  const signature = state.blocks.map((block) => {
    if (block.kind === "user") return `user:${block.seq}`
    if (block.kind === "assistant") return `assistant:${block.seq}:${block.text}`
    if (block.kind === "tool") return `tool:${block.seq}:${block.call.id}`
    if (block.kind === "runtime_task") return `task:${block.seq}:${block.task.id}:${block.task.status}`
    if (block.kind === "turn_end") return `end:${block.seq}`
    return `other:${block.kind}`
  })
  assert.deepEqual(signature, [
    "user:1",
    "assistant:2:I’ll inspect the renderer first.",
    "tool:4:root-read",
    "tool:6:agent-call",
    "task:7:agent-task:completed",
    "tool:8:child-search",
    "task:12:native-agent:completed",
    "assistant:13:The ordered transcript is ready.",
    "end:15",
  ])

  const [group] = groupTurns(state.blocks)
  const hierarchy = buildWorkHierarchy(group.work)
  assert.deepEqual(
    hierarchy.roots.map((block) => block.kind === "tool" ? block.call.id : block.kind === "runtime_task" ? block.task.id : block.kind),
    ["assistant", "root-read", "agent-call", "native-agent"],
  )
  assert.deepEqual(hierarchy.childrenByParent.get("agent-call")?.map((block) => block.call.id), ["child-search"])
  assert.equal(group.answer?.text, "The ordered transcript is ready.")
})

test("a tiny partial token keeps the live thinking state instead of flashing a stalled answer", () => {
  assert.equal(shouldRevealLiveText("I", false), false)
  assert.equal(shouldRevealLiveText("The sub", false), true)
  assert.equal(shouldRevealLiveText("Done.", true), true)
  assert.equal(shouldRevealLiveText("🌿".repeat(11), false), false)
  assert.equal(shouldRevealLiveText("🌿".repeat(11) + "a", false), true)
  assert.equal(shouldRevealLiveText("🌿".repeat(10) + "ab", false), true)
  assert.equal(shouldRevealLiveText("a".repeat(11), false), false)
  assert.equal(shouldRevealLiveText("a".repeat(12), false), true)
  assert.equal(shouldRevealLiveText(" ".repeat(100), false), false)
})

test("subagent tools stay beneath the delegated task that ran them", () => {
  const tool = (id, parentId = null) => ({
    kind: "tool",
    id: `tool:${id}`,
    turnId: "turn-1",
    at: "2026-09-03T00:00:01Z",
    call: { id, name: "Bash", input: {}, parent_id: parentId },
    stream: "",
    output: null,
    isError: false,
    complete: true,
  })
  const delegated = tool("agent")
  delegated.call.name = "Agent"
  const childRead = tool("child-read", "agent")
  const nestedAgent = tool("nested-agent", "agent")
  nestedAgent.call.name = "Agent"
  const grandchildSearch = tool("grandchild-search", "nested-agent")
  const rootCommand = tool("root-command")
  const orphan = tool("orphan", "missing-parent")
  const cycleA = tool("cycle-a", "cycle-b")
  const cycleB = tool("cycle-b", "cycle-a")

  const hierarchy = buildWorkHierarchy([
    delegated,
    childRead,
    nestedAgent,
    grandchildSearch,
    rootCommand,
    orphan,
    cycleA,
    cycleB,
  ])

  assert.deepEqual(
    hierarchy.roots.map((block) => block.call.id),
    ["agent", "root-command", "orphan", "cycle-a", "cycle-b"],
  )
  assert.deepEqual(
    hierarchy.childrenByParent.get("agent")?.map((block) => block.call.id),
    ["child-read", "nested-agent"],
  )
  assert.deepEqual(
    hierarchy.childrenByParent.get("nested-agent")?.map((block) => block.call.id),
    ["grandchild-search"],
  )
})

test("native response images keep their chronological work position without duplicate or child output", () => {
  const image = { kind: "image_received", id: "image-1", origin: ROOT, source: "data:image/png;base64,YQ==" }
  const narration = (id, text) => ({ kind: "assistant_message_completed", message_id: id, origin: ROOT, text, thinking: null })
  const state = fold([start, narration("before", "Before image"), image, image, { ...image, id: "child-image", origin: agentOrigin("child") }, narration("after", "After image")])
  assert.deepEqual(groupTurns(state.blocks)[0].work.map((block) => block.kind), ["assistant", "image", "assistant"])
  const settled = fold([start, narration("before", "Before image"), image, narration("after", "Final answer"), done])
  const group = groupTurns(settled.blocks)[0]
  assert.deepEqual(group.work.map((block) => block.kind), ["assistant"])
  assert.equal(group.images[0].source, image.source)
  assert.equal(group.answer.text, "Final answer")
})


test("provider usage keeps context separate from spending and merges sparse quota windows", () => {
  let state = emptyThreadState()
  const update = (seq, usage) => { state = applyEvent(state, { seq, thread_id: "thread", turn_id: null, at: AT, kind: "provider_usage_updated", usage }) }
  update(1, { context: { used_tokens: 12000, window_tokens: 200000 } })
  update(2, { limits: [{ name: "Weekly", used_percent: 40, resets_at: null, window_minutes: 10080 }] })
  update(3, { limits: [{ name: "5-hour", used_percent: 25, resets_at: 1900000000, window_minutes: 300 }] })
  update(4, { context: { used_tokens: 4000, window_tokens: 200000 } })
  assert.equal(state.providerUsage.context.used_tokens, 4000)
  assert.equal(state.providerUsage.limits.length, 2)
  assert.equal(state.blocks.length, 0)
  update(2, { context: { used_tokens: 500000, window_tokens: 200000 } })
  assert.equal(state.providerUsage.context.used_tokens, 4000)
})


test("sparse quota updates retain a known window and reset time", () => {
  let state = emptyThreadState()
  state = applyEvent(state, { seq: 1, thread_id: "thread", at: AT, kind: "provider_usage_updated", usage: { limits: [{ name: "Primary", used_percent: 20, window_minutes: 300, resets_at: 1900000000 }] } })
  state = applyEvent(state, { seq: 2, thread_id: "thread", at: AT, kind: "provider_usage_updated", usage: { limits: [{ name: "Primary", used_percent: 30, window_minutes: null, resets_at: null }] } })
  assert.deepEqual(state.providerUsage.limits, [{ name: "Primary", used_percent: 30, window_minutes: 300, resets_at: 1900000000 }])
})

test("reset wording the daemon could not read fills in only where no reset time is ahead", () => {
  const usage = (seq, resets_at, resets_text) => ({ seq, thread_id: "thread", at: AT, kind: "provider_usage_updated", usage: { limits: [{ name: "Weekly", used_percent: 4, window_minutes: 10080, resets_at, ...(resets_text ? { resets_text } : {}) }] } })
  const ahead = Math.floor(Date.now() / 1000) + 3600
  let state = applyEvent(emptyThreadState(), usage(1, ahead))
  state = applyEvent(state, usage(2, null, "Dec 25, 4pm"))
  assert.deepEqual(state.providerUsage.limits[0], { name: "Weekly", used_percent: 4, window_minutes: 10080, resets_at: ahead }, "a time still ahead beats text")
  state = applyEvent(emptyThreadState(), usage(1, 1000))
  state = applyEvent(state, usage(2, null, "Dec 25, 4pm"))
  state = applyEvent(state, usage(3, null))
  assert.deepEqual(state.providerUsage.limits[0], { name: "Weekly", used_percent: 4, window_minutes: 10080, resets_at: null, resets_text: "Dec 25, 4pm" }, "text replaces a passed time and survives silence")
  state = applyEvent(state, usage(4, ahead))
  assert.deepEqual(state.providerUsage.limits[0], { name: "Weekly", used_percent: 4, window_minutes: 10080, resets_at: ahead }, "a reported time clears the text")
})


test("native command catalogs survive unrelated events and reload", () => {
  const thread = { id: "thread-1", last_seq: 0 }
  let state = seedFromGet({ thread, transcript: [], pending_approvals: [], provider_commands: [{ name: "review", description: "Review changes" }] })
  assert.equal(state.providerCommands[0].name, "review")
  state = applyEvent(state, { kind: "provider_commands_updated", commands: [{ name: "check", description: "Check" }], seq: 1, thread_id: thread.id })
  state = applyEvent(state, { kind: "provider_notice", level: "info", text: "ready", seq: 2, thread_id: thread.id })
  assert.equal(state.providerCommands[0].name, "check")
})


test("async questions stay answerable through completion and reload without blocking approvals", () => {
  const request = { id: "question", questions: [{ title: "Window?", options: ["Allow", "Keep current"] }, { title: "Constraints?", options: [] }] }
  const state = fold([start, { kind: "async_questions_requested", request }, done, { kind: "provider_session_released", reason: "idle" }])
  assert.deepEqual(state.pendingQuestions, [request])
  assert.deepEqual(state.pendingApprovals, [])
  const loaded = seedFromGet({ thread: { last_seq: 4 }, transcript: [], pending_approvals: [], pending_questions: state.pendingQuestions })
  assert.deepEqual(loaded.pendingQuestions, [request])
  const answered = applyEvent(state, { seq: 5, turn_id: T, at: AT, kind: "async_questions_answered", request_id: request.id, answers: ["Keep current", "Use scratch data"], message_id: "answer", message: { parts: [{ type: "text", text: "Keep current. Use scratch data." }] } })
  assert.deepEqual(answered.pendingQuestions, [])
  const groups = groupTurns(answered.blocks)
  assert.equal(groups[0].user.id, "u1", "an answer must not replace the original prompt")
  assert.equal(groups[1].user.id, "answer", "the answer opens the segment it resumes")
})

test("an idle async answer has one user bubble when its turn and receipt arrive", () => {
  const state = fold([start, { kind: "async_questions_answered", request_id: "q", answers: ["hi"], message_id: start.message_id, message: start.message }])
  assert.equal(state.blocks.filter(block => block.kind === "user").length, 1)
})

test("streaming a later turn preserves earlier turn groups for memoized views", () => {
  const group = createTurnGrouper()
  const older = { kind: "user", id: "old-user", turnId: "old", at: AT, seq: 1, message: { content: [{ type: "text", text: "Earlier request" }] } }
  const current = { kind: "assistant", id: "current#0", messageId: "current", turnId: "current", at: AT, seq: 2, origin: ROOT, segment: 0, text: "Hello", thinking: "", complete: false }
  const before = group([older, current])
  const changed = { ...current, text: "Hello world" }
  const after = group([older, changed])
  assert.equal(after[0], before[0], "An unchanged earlier turn must not rerender on a new delta")
  assert.notEqual(after[1], before[1])
  assert.deepEqual(after, groupTurns([older, changed]))
  assert.equal(group([older, changed])[1], after[1])
})

test("incremental running-turn updates stay equivalent across live block kinds", () => {
  const group = createTurnGrouper()
  const older = { kind: "user", id: "old-user", turnId: "old", at: AT, seq: 1, message: { parts: [{ type: "text", text: "Earlier request" }] } }
  const olderAnswer = { kind: "assistant", id: "old#0", messageId: "old", turnId: "old", at: AT, seq: 2, origin: ROOT, segment: 0, text: "Done", thinking: "", complete: true }
  const olderEnd = { kind: "turn_end", id: "end:old", turnId: "old", at: AT, seq: 3, stopReason: "completed", usage: USAGE, costUsd: null, durationMs: 5, terminalMessageId: "old", error: null }
  const prompt = { kind: "user", id: "current-user", turnId: "current", at: AT, seq: 4, message: { parts: [{ type: "text", text: "Current request" }] } }
  const tool = { kind: "tool", id: "tool:current", turnId: "current", at: AT, seq: 5, origin: ROOT, call: readTool("current"), stream: "", output: null, isError: false, complete: false }
  const task = { kind: "runtime_task", id: "task:current", turnId: "current", at: AT, seq: 6, task: runtimeTask("current") }
  const approval = { kind: "approval", id: "approval:current", turnId: "current", at: AT, seq: 7, approval: { id: "current", summary: "Run it" }, decision: null }
  const tail = { kind: "assistant", id: "current#0", messageId: "current", turnId: "current", at: AT, seq: 8, origin: ROOT, segment: 0, text: "Hello", thinking: "", complete: false }
  let blocks = [older, olderAnswer, olderEnd, prompt, tool, task, approval, tail]
  const before = group(blocks)

  for (const [index, update] of [
    [4, { ...tool, stream: "partial output" }],
    [5, { ...task, task: { ...task.task, status: "waiting", detail: "Waiting" } }],
    [6, { ...approval, decision: { decision: "allow", scope: "once" } }],
    [7, { ...tail, text: "Hello world" }],
  ]) {
    blocks = blocks.map((block, blockIndex) => blockIndex === index ? update : block)
    const actual = group(blocks)
    assert.equal(actual[0], before[0], "an unrelated settled turn remains referentially stable")
    assert.deepEqual(actual, groupTurns(blocks))
  }
})

test("incremental grouping falls back exactly across settlement, edits, and rewinds", () => {
  const group = createTurnGrouper()
  const prompt = { kind: "user", id: "current-user", turnId: "current", at: AT, seq: 1, message: { parts: [{ type: "text", text: "Current request" }] } }
  const tool = { kind: "tool", id: "tool:current", turnId: "current", at: AT, seq: 2, origin: ROOT, call: readTool("current"), stream: "", output: null, isError: false, complete: false }
  const tail = { kind: "assistant", id: "current#0", messageId: "current", turnId: "current", at: AT, seq: 3, origin: ROOT, segment: 0, text: "Hello", thinking: "Working", complete: false }
  let blocks = [prompt, tool, tail]
  group(blocks)

  blocks = [prompt, tool, { ...tail, text: "Hello world", thinking: "Finished", complete: true }]
  let actual = group(blocks)
  assert.deepEqual(actual, groupTurns(blocks), "assistant settlement stays exact on the incremental path")
  assert.equal(actual[0].liveTextId, null)

  const turnEnd = { kind: "turn_end", id: "end:current", turnId: "current", at: AT, seq: 4, stopReason: "completed", usage: USAGE, costUsd: null, durationMs: 5, terminalMessageId: "current", error: null }
  blocks = [...blocks, turnEnd]
  actual = group(blocks)
  assert.deepEqual(actual, groupTurns(blocks), "turn-end append settles through the structural fallback")

  blocks = blocks.map((block) => block === tool ? { ...tool, output: "done", complete: true } : block)
  actual = group(blocks)
  assert.deepEqual(actual, groupTurns(blocks), "late settled updates use the full grouping semantics")

  blocks = blocks.map((block, index) => index === 0 ? { ...prompt, id: "renamed-user" } : index === 1 ? { ...blocks[1], id: "tool:renamed" } : block)
  assert.deepEqual(group(blocks), groupTurns(blocks), "multiple replacements fall back exactly")

  blocks = [{ ...prompt, id: "rewound-user", turnId: "rewound" }]
  assert.deepEqual(group(blocks), groupTurns(blocks), "rewind and turn identity changes reset the cache exactly")
  assert.deepEqual(group([]), [])
})

test("incremental appends regroup only their own turn and keep settled turns stable", () => {
  const group = createTurnGrouper()
  const older = { kind: "user", id: "old-user", turnId: "old", at: AT, seq: 1, message: { parts: [{ type: "text", text: "Earlier" }] } }
  const olderEnd = { kind: "turn_end", id: "end:old", turnId: "old", at: AT, seq: 2, stopReason: "completed", usage: USAGE, costUsd: null, durationMs: 5, terminalMessageId: null, error: null }
  const prompt = { kind: "user", id: "current-user", turnId: "current", at: AT, seq: 3, message: { parts: [{ type: "text", text: "Current" }] } }
  const tail = { kind: "assistant", id: "current#0", messageId: "current", turnId: "current", at: AT, seq: 4, origin: ROOT, segment: 0, text: "Hi", thinking: "", complete: false }
  let blocks = [older, olderEnd, prompt, tail]
  const first = group(blocks)

  const tool = { kind: "tool", id: "tool:current", turnId: "current", at: AT, seq: 5, origin: ROOT, call: readTool("current"), stream: "", output: null, isError: false, complete: false }
  blocks = [...blocks, tool]
  let actual = group(blocks)
  assert.equal(actual[0], first[0], "the settled turn stays referentially stable")
  assert.deepEqual(actual, groupTurns(blocks), "appending to the live turn matches a full regroup")

  const changed = { ...tail, text: "Replacement" }
  const combined = [older, olderEnd, prompt, changed, tool, { ...tool, id: "more", call: readTool("more") }]
  assert.deepEqual(group(combined), groupTurns(combined), "prefix edits and an append in the same update")
  group(blocks)

  const late = { kind: "notice", id: "late", turnId: "old", at: AT, seq: 6, level: "info", text: "Late" }
  blocks = [...blocks, late]
  actual = group(blocks)
  assert.equal(actual[0].turnId, "old")
  assert.deepEqual(actual, groupTurns(blocks), "a late event for an earlier turn keeps its position")

  const blank = { kind: "assistant", id: "blank#0", messageId: "blank", turnId: "blank", at: AT, seq: 7, origin: ROOT, segment: 0, text: "", thinking: "", complete: true }
  blocks = [...blocks, blank]
  assert.deepEqual(group(blocks), groupTurns(blocks), "a turn with no visible group matches a full regroup")
  blocks = [...blocks, { kind: "notice", id: "blank-note", turnId: "blank", at: AT, seq: 8, level: "info", text: "Note" }]
  assert.deepEqual(group(blocks), groupTurns(blocks), "appending after an empty turn still regroups exactly")

  const reverted = { kind: "reverted", id: "revert:old", turnId: "old", at: AT, seq: 9, commit: "c", filesRestored: true, conversation: "forked" }
  blocks = [...blocks, reverted]
  actual = group(blocks)
  assert.deepEqual(actual, groupTurns(blocks), "appended rewinds still flip cross-turn flags")
  const whileRewound = [...blocks, { ...late, id: "rewound-note", turnId: "current", seq: 10 }]
  assert.deepEqual(group(whileRewound), groupTurns(whileRewound), "appends preserve existing rewind flags")
  blocks = blocks.slice(0, -1)
  assert.deepEqual(group(blocks), groupTurns(blocks), "removing a rewind clears the cached flags")
  blocks = [...blocks, { kind: "notice", id: "after-clear", turnId: "current", at: AT, seq: 10, level: "info", text: "After" }]
  actual = group(blocks)
  assert.equal(actual[1].discarded, false, "the append fast path stays disabled until a full regroup clears stale flags")
  assert.deepEqual(actual, groupTurns(blocks))
})

test("turn grouping updates late events, follows ordering, and drops rewound turns", () => {
  const group = createTurnGrouper()
  const a = { kind: "notice", id: "a", turnId: "a", at: AT, seq: 1, level: "info", text: "First" }
  const b = { ...a, id: "b", turnId: "b", seq: 2 }
  const before = group([a, b])
  const late = { ...a, text: "Updated" }
  const after = group([b, late])
  assert.equal(after[0], before[1])
  assert.notEqual(after[1], before[0])
  assert.deepEqual(after, groupTurns([b, late]))
  assert.deepEqual(group([late]), groupTurns([late]))
  assert.deepEqual(group([]), [])
  assert.deepEqual(group([a, b]), groupTurns([a, b]))
})

// Regression probe: daemon has already settled a background-process turn.

test("background follow-up tools and final answer open their own segment", () => {
  const state = fold([
    start,
    { kind: "assistant_message_completed", message_id: "waiting", text: "Waiting for the task.", thinking: null, origin: ROOT },
    { ...done, terminal_message_id: "waiting" },
    { kind: "tool_call_started", turn_id: null, call: readTool("follow-up-read"), origin: ROOT },
    { kind: "tool_call_completed", turn_id: null, tool_call_id: "follow-up-read", output: null, is_error: false },
    { kind: "assistant_message_completed", turn_id: null, message_id: "follow-up-answer", text: "Final result.", thinking: null, origin: ROOT },
  ])
  const groups = groupTurns(state.blocks)
  assert.equal(groups.length, 2, "the late report is its own response, not folded into the settled one")
  assert.equal(groups[0].answer?.text, "Waiting for the task.")
  assert.equal(groups[1].continuation, true)
  assert.deepEqual(groups[1].work.map((block) => block.kind), ["tool", "assistant"])
})


test("a report during a working turn stays inside that turn", () => {
  const state = fold([
    start,
    { kind: "assistant_message_completed", message_id: "waiting", text: "Waiting for the task.", thinking: null, origin: ROOT },
    { kind: "assistant_message_completed", turn_id: null, message_id: "follow-up-answer", text: "Final result.", thinking: null, origin: ROOT },
    { ...done, terminal_message_id: "follow-up-answer" },
  ])
  const groups = groupTurns(state.blocks)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].answer?.text, "Final result.")
})

test("a runtime task start explicitly reactivates a reusable completed agent", () => {
  let state = fold([
    { kind: "runtime_task_started", task: runtimeTask("agent") },
    { kind: "runtime_task_completed", task: runtimeTask("agent", { status: "completed", completed_at: AT }) },
    { kind: "runtime_task_updated", task: runtimeTask("agent") },
  ])
  assert.equal(state.blocks.find((block) => block.kind === "runtime_task").task.status, "completed")

  state = applyEvent(state, {
    seq: 4,
    turn_id: T,
    at: AT,
    kind: "runtime_task_started",
    task: runtimeTask("agent", { updated_at: "2026-09-03T00:00:01Z" }),
  })
  assert.equal(state.blocks.find((block) => block.kind === "runtime_task").task.status, "running")
})



test("native resumption keeps the settled segment and opens its own", () => {
  const events = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/claude-process-resumed.json", import.meta.url), "utf8"))
  let state = emptyThreadState()
  for (const event of events) {
    state = applyEvent(state, event)
    if (event.kind === "turn_resumed") {
      const groups = groupTurns(state.blocks)
      assert.equal(groups.length, 2, "the report opens its segment at once")
      assert.equal(groups[0].running, false)
      assert.equal(groups[0].end.durationMs, 1000, "the settled fold keeps its own elapsed time")
      assert.equal(groups[1].running, true)
      assert.equal(groups[1].startedAt, event.at, "the new segment counts from the report")
      assert.equal(groups[1].answer, null)
      assert.equal(groups[1].end, null)
    }
  }
  const groups = groupTurns(state.blocks)
  assert.equal(groups.length, 2)
  assert.equal(groups[1].running, false)
  assert.equal(groups[1].answer.text, "All four replay arms completed. **The results are ready.**")
  assert.equal(groups[1].end.usage.input_tokens, 3)
  assert.equal(groups[1].end.durationMs, 25000, "the late segment's fold excludes the idle wait")
  assert.equal(state.blocks.filter((block) => block.kind === "turn_end").length, 2)
  assert.equal(groups[1].work.filter((block) => block.kind === "tool").length, 1)
  assert.equal(state.blocks.filter((block) => block.kind === "user").length, 1)
  const resumed = applyEvent(state, { ...events[5], seq: 13 })
  const failed = applyEvent(resumed, { ...events[5], seq: 14, kind: "turn_failed", error: "Provider disconnected" })
  const failedGroups = groupTurns(failed.blocks)
  assert.equal(failedGroups.at(-1).end.error, "Provider disconnected")
  assert.equal(failed.blocks.filter((block) => block.kind === "turn_end").length, 3)
})


test("mobile live projection keeps each segment summary when Claude resumes", async () => {
  const mobile = await import("../../../apps/mobile/src/state/transcript.ts")
  const events = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/claude-process-resumed.json", import.meta.url), "utf8"))
  let state = mobile.emptyThreadState()
  for (const event of events) {
    state = mobile.applyEvent(state, event)
    if (event.kind === "turn_resumed") assert.equal(state.blocks.filter((entry) => entry.kind === "turn_end").length, 1)
  }
  const summaries = state.blocks.filter((entry) => entry.kind === "turn_end")
  assert.equal(summaries.length, 2)
  assert.equal(summaries.at(-1).terminalMessageId, events.at(-1).terminal_message_id)
  assert.equal(state.blocks.filter((entry) => entry.kind === "user").length, 1)
  assert.equal(state.blocks.filter((entry) => entry.kind === "tool").length, 1)
})

test("rotation fixtures fold to the signatures the reload projector produces", async () => {
  const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../fixtures/transcript/${name}.json`, import.meta.url), "utf8"))
  const expected = fixture("coordinator-rotation.expected")
  const mobile = await import("../../../apps/mobile/src/state/transcript.ts")
  const signature = (blocks) =>
    blocks.flatMap((block) => {
      if (block.kind === "user") return [`user:${block.seq}`]
      if (block.kind === "turn_end") return [`end:${block.seq}`]
      if (block.kind !== "rotation") return []
      const lines = block.handoff?.split("\n")
      return [[
        "rotation", block.seq, block.pending ? "pending" : "settled", block.reason, block.handoffStatus?.status ?? "-",
        block.edited ? "edited" : "unedited", lines ? `${lines[0]}/${lines.length}` : "-",
        block.carried ? [block.carried.children, block.carried.pull_requests, block.carried.tasks, block.carried.commits].join("/") : "-",
        block.to?.kind ?? "-", `turn=${block.turnId.slice(-2)}`,
      ].join(":")]
    })
  for (const [name, rows] of Object.entries(expected)) {
    const events = fixture(name)
    for (const reducer of [{ emptyThreadState, applyEvent }, mobile]) {
      let state = reducer.emptyThreadState()
      for (const event of events) state = reducer.applyEvent(state, event)
      assert.deepEqual(signature(state.blocks), rows, name)
    }
  }
  assert.equal(Object.keys(expected).length, 5)
})

test("steering adds chronological user input without replacing the original prompt", () => {
  const prompt = { kind: "message_steered", message_id: "steered", message: { parts: [{ type: "text", text: "Also verify mobile" }] } }
  const state = fold([start, prompt, prompt, done])
  const [group] = groupTurns(state.blocks)
  assert.equal(group.user.id, "u1")
  assert.equal(group.work.filter(block => block.kind === "user").length, 1)
  assert.equal(group.work.find(block => block.kind === "user").message.parts[0].text, "Also verify mobile")
})

test("notes hydrate and replay without inserting transcript rows or losing newer edits", () => {
  const state = seedFromGet({ thread: { last_seq: 2 }, transcript: [], pending_approvals: [], notes: { text: "Saved", revision: 3 } })
  const before = state.blocks
  const stale = applyEvent(state, { seq: 3, at: AT, kind: "thread_notes_updated", notes: { text: "Old", revision: 2 } })
  assert.equal(stale.notes.text, "Saved")
  const next = applyEvent(stale, { seq: 4, at: AT, kind: "thread_notes_updated", notes: { text: "New", revision: 4 } })
  assert.deepEqual(next.notes, { text: "New", revision: 4 })
  assert.equal(next.blocks, before)
})

test("artifact publication requires native successful receipts and republishing retains the URL", async () => {
  const { artifactView, publishArtifactPrompt, claudeArtifactUrl } = await import("../src/artifacts.ts");
  const receipt = { seq: 42, at: "2026-09-09T00:00:00Z", call: { id: "a", name: "Artifact", input: { file_path: "artifacts/demo.html", title: "Demo" } }, output: { url: "https://claude.ai/public/artifacts/example" }, is_error: false };
  assert.equal(artifactView(receipt).status, "published");
  assert.equal(artifactView({ ...receipt, output: null }).status, "publishing");
  assert.equal(artifactView({ ...receipt, is_error: true }).url, null);
  assert.equal(artifactView({ ...receipt, call: { ...receipt.call, name: "Write" } }), null);
  assert.equal(artifactView({ ...receipt, output: "https://claude.ai.attacker.test/fake" }).status, "completed");
  for (const url of ["javascript:alert(1)", "https://user:secret@claude.ai/artifacts/a", "https://claude.ai:8443/artifacts/a", "https://claude.ai/login", "https://claude.ai/settings/connectors"]) assert.equal(claudeArtifactUrl(url), null);
  const prompt = publishArtifactPrompt(artifactView(receipt));
  assert.match(prompt, /https:\/\/claude.ai\/public\/artifacts\/example/);
  assert.match(prompt, /Never force/);
  assert.match(prompt, /Check whether a publishing tool is actually available/);
  assert.match(prompt, /Do not promise that another message or turn/);
  assert.match(prompt, /only after a successful tool receipt/);
  assert.throws(() => publishArtifactPrompt({ path: null, url: null }));
});


test("completed tool results release duplicate stream text but preserve fallback output", () => {
  for (const output of ["x".repeat(1024 * 1024), null, 0, false]) {
    const stream = "x".repeat(1024 * 1024)
    let state = emptyThreadState()
    const ev = (seq, payload) => ({ seq, thread_id: "t", turn_id: T, at: AT, ...payload })
    state = applyEvent(state, ev(1, { kind: "tool_call_started", call: { id: "tool", name: "exec", input: {}, parent_id: null } }))
    state = applyEvent(state, ev(2, { kind: "tool_call_output_delta", tool_call_id: "tool", delta: stream }))
    assert.equal(state.blocks[0].stream, stream)
    state = applyEvent(state, ev(3, { kind: "tool_call_completed", tool_call_id: "tool", output, is_error: false }))
    assert.equal(state.blocks[0].stream.length, typeof output === "string" ? 0 : stream.length)
    assert.equal(state.blocks[0].output, output)
  }
})


test("distinct and transport-only completed tool streams remain available", () => {
  for (const [stream, output] of [["live details", "final result"], ["agentId: helper send_message", "agentId: helper send_message"]]) {
    let state = emptyThreadState()
    const ev = (seq, payload) => ({ seq, thread_id: "t", turn_id: T, at: AT, ...payload })
    state = applyEvent(state, ev(1, { kind: "tool_call_started", call: { id: "tool", name: "exec", input: {}, parent_id: null } }))
    state = applyEvent(state, ev(2, { kind: "tool_call_output_delta", tool_call_id: "tool", delta: stream }))
    state = applyEvent(state, ev(3, { kind: "tool_call_completed", tool_call_id: "tool", output, is_error: false }))
    assert.equal(state.blocks[0].stream, stream)
  }
})


test("compact live completions stay hydratable and preserve distinct streams and receipts", () => {
  for (const stream of ["", "live details\n".repeat(10000), "agentId: helper send_message"]) {
    let state = emptyThreadState()
    const ev = (seq, payload) => ({ seq, thread_id: "t", turn_id: T, at: AT, ...payload })
    state = applyEvent(state, ev(1, { kind: "tool_call_started", call: { id: "tool", name: "exec", input: {}, parent_id: null } }))
    state = applyEvent(state, ev(2, { kind: "tool_call_output_delta", tool_call_id: "tool", delta: stream }))
    state = applyEvent(state, ev(3, { kind: "tool_call_completed", tool_call_id: "tool", output: null, output_omitted: true, is_error: true }))
    assert.equal(state.blocks[0].stream, stream)
    assert.equal(state.blocks[0].output, null)
    assert.equal(state.blocks[0].outputOmitted, true)
    assert.equal(state.blocks[0].complete, true)
    assert.equal(state.blocks[0].isError, true)
  }
})

test("saved rows distinguish a lazily recoverable stream from canonical output", () => {
  const state = seedFromGet({
    thread: { last_seq: 9 },
    transcript: [{
      role: "tool_call", turn_id: T, seq: 7, origin: { kind: "root" },
      call: { id: "tool", name: "exec", input: {} }, output: "canonical",
      stream_omitted: true, is_error: false, complete: true, at: AT,
    }],
    pending_approvals: [],
  })
  assert.equal(state.blocks[0].output, "canonical")
  assert.equal(state.blocks[0].outputOmitted, false)
  assert.equal(state.blocks[0].stream, "")
  assert.equal(state.blocks[0].streamOmitted, true)
})

test("an omitted settled stream ignores partial late deltas until exact hydration", () => {
  let state = seedFromGet({
    thread: { last_seq: 3 },
    transcript: [{
      role: "tool_call", turn_id: T, seq: 1, origin: { kind: "root" },
      call: { id: "tool", name: "exec", input: {} }, output: null,
      stream_omitted: true, is_error: false, complete: true, at: AT,
    }],
    pending_approvals: [],
  })
  state = applyEvent(state, { seq: 4, thread_id: "t", turn_id: T, at: AT, kind: "tool_call_output_delta", tool_call_id: "tool", delta: "partial suffix" })
  assert.equal(state.blocks[0].stream, "")
  assert.equal(state.blocks[0].streamOmitted, true)
  assert.equal(state.lastSeq, 4)
})


test("native child delivery state does not remount transcript rows and survives streaming", () => {
  let state = applyEvent(emptyThreadState(), { seq: 1, thread_id: "child", turn_id: T, at: AT, kind: "turn_started", message_id: "launch", message: { parts: [{ type: "text", text: "Original task" }] } })
  const blocks = state.blocks
  const record = { id: "child-input", thread_id: "child", task_id: "task", native_task_id: "task", session_instance_id: "process", turn_id: T, message: { parts: [{ type: "text", text: "Queued user input" }] }, status: "pending", created_at: AT, updated_at: AT }
  state = applyEvent(state, { seq: 2, thread_id: "child", turn_id: T, at: AT, kind: "subagent_message_updated", message: record })
  assert.equal(state.blocks, blocks)
  assert.equal(state.subagentMessages[0].status, "pending")
  state = applyEvent(state, { seq: 3, thread_id: "child", turn_id: T, at: AT, kind: "assistant_text_delta", message_id: "child-response", origin: ROOT, delta: "Readable child output" })
  const streamed = state.blocks
  assert.equal(state.subagentMessages[0], record)
  state = applyEvent(state, { seq: 4, thread_id: "child", turn_id: T, at: AT, kind: "subagent_message_updated", message: { ...record, status: "delivered" } })
  assert.equal(state.blocks, streamed)
  assert.equal(state.subagentMessages.length, 1)
  assert.equal(state.subagentMessages[0].status, "delivered")
})

test("OMP recovery preserves explicit progress/tool order and exact final text live, settled and reloaded", async () => {
  const events = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/omp-recovered-boundaries.json", import.meta.url), "utf8"))
  const correction = events.at(-1)
  const exact = correction.blocks.at(-1).text
  let state = emptyThreadState()
  for (const event of events.slice(0, -2)) state = applyEvent(state, event)
  assert.equal(groupTurns(state.blocks)[0].answer, null, "live output remains work before completion")
  state = applyEvent(state, events.at(-2))
  assert.equal(groupTurns(state.blocks)[0].answer.text, events.find(e => e.kind === "assistant_message_completed").text)
  const originalTools = state.blocks.filter(b => b.kind === "tool")
  state = applyEvent(state, correction)
  const settled = groupTurns(state.blocks)[0]
  assert.equal(settled.answer.text, exact)
  assert.deepEqual(settled.work.filter(b => b.kind === "assistant" && b.text).map(b => b.text), correction.blocks.slice(0, -1).filter(b => b.text).map(b => b.text))
  assert.deepEqual(state.blocks.filter(b => b.kind === "tool"), originalTools)
  assert.deepEqual(settled.work.map(b => b.kind), ["assistant", "assistant", "tool", "tool", "assistant"])
  assert.equal(settled.work[1].thinking, "Inspect native ordering.")
  assert.deepEqual(applyEvent(state, { ...correction, seq: correction.seq + 1 }).blocks, state.blocks, "duplicate correction retains row identities")
  const transcript = state.blocks.map(b => b.kind === "assistant" ? {
    role: "assistant", id: b.messageId, turn_id: b.turnId, seq: b.seq, origin: b.origin, segment: b.segment,
    text: b.text, thinking: b.thinking || null, thinking_complete: b.thinkingComplete, complete: b.complete, at: b.at,
  } : b.kind === "tool" ? { role: "tool_call", turn_id: b.turnId, seq: b.seq, origin: b.origin, call: b.call,
    output: b.output, complete: b.complete, is_error: b.isError, at: b.at,
  } : b.kind === "user" ? { role: "user", id: b.id, turn_id: b.turnId, seq: b.seq, message: b.message, at: b.at }
    : { role: "turn_summary", turn_id: b.turnId, seq: b.seq, at: b.at, stop_reason: b.stopReason, usage: b.usage,
      cost_usd: b.costUsd, duration_ms: b.durationMs, terminal_message_id: b.terminalMessageId, error: null })
  const reloaded = seedFromGet({ thread: { id: correction.thread_id, last_seq: correction.seq }, transcript: JSON.parse(JSON.stringify(transcript)), pending_approvals: [] })
  assert.equal(groupTurns(reloaded.blocks)[0].answer.text, exact)
  assert.deepEqual(groupTurns(reloaded.blocks)[0].work.map(b => b.kind), settled.work.map(b => b.kind))
  const mobile = await import("../../../apps/mobile/src/state/transcript.ts")
  let mobileState = mobile.emptyThreadState()
  for (const event of events) mobileState = mobile.applyEvent(mobileState, event)
  assert.equal(groupTurns(mobileState.blocks)[0].answer.text, exact)
  const mobileReloaded = mobile.seedFromGet({ thread: { id: correction.thread_id, last_seq: correction.seq }, transcript, pending_approvals: [] })
  assert.equal(groupTurns(mobileReloaded.blocks)[0].answer.text, exact)
})


test("explicit OMP native text identities keep adjacent progress separate from the final answer", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/omp-recovered-boundaries.json", import.meta.url), "utf8"))
  const recovered = fixture.at(-1)
  const blocks = recovered.blocks
  const payloads = [start, ...blocks.flatMap(block => [
    ...(block.text ? [{ kind: "assistant_text_delta", message_id: block.message_id, origin: ROOT, delta: block.text }] : []),
    ...(block.thinking ? [{ kind: "assistant_thinking_delta", message_id: block.message_id, origin: ROOT, delta: block.thinking }] : []),
    { kind: "assistant_message_completed", message_id: block.message_id, origin: ROOT, text: block.text, thinking: block.thinking },
  ])]
  const live = fold(payloads)
  assert.equal(groupTurns(live.blocks)[0].answer, null)
  const settled = applyEvent(live, { ...done, terminal_message_id: recovered.terminal_message_id, seq: live.lastSeq + 1, turn_id: T, at: AT })
  const group = groupTurns(settled.blocks)[0]
  assert.equal(group.answer.text, blocks.at(-1).text)
  assert.deepEqual(group.work.filter(b => b.kind === "assistant" && b.text).map(b => b.text), blocks.slice(0, -1).filter(b => b.text).map(b => b.text))
})

test("historical OMP correction leaves a newer loaded turn's objects intact", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/omp-recovered-boundaries.json", import.meta.url), "utf8"))
  const newer = fold([start, { kind: "assistant_message_completed", message_id: "newer", origin: ROOT, text: "Newer exact answer", thinking: null }, { ...done, terminal_message_id: "newer" }])
  const corrected = applyEvent(newer, { ...fixture.at(-1), seq: newer.lastSeq + 1 })
  assert.deepEqual(corrected.blocks, newer.blocks)
  assert.ok(corrected.blocks.every((block, i) => block === newer.blocks[i]))
  assert.equal(groupTurns(corrected.blocks)[0].answer.text, "Newer exact answer")
})

test("account transitions stay on the latest conversation turn after old-turn recovery and background updates", async () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../fixtures/transcript/omp-recovered-boundaries.json", import.meta.url), "utf8"))
  const group = createTurnGrouper()
  let state = emptyThreadState()
  for (const event of fixture.slice(0, -1)) state = applyEvent(state, event)
  let seq = state.lastSeq
  const newerTurn = "newer-turn"
  for (const payload of [
    { ...start, message_id: "newer-user" },
    { kind: "assistant_message_completed", message_id: "newer-answer", origin: ROOT, text: "Newer exact answer", thinking: null },
    { ...done, terminal_message_id: "newer-answer" },
  ]) state = applyEvent(state, { ...payload, seq: ++seq, turn_id: newerTurn, at: AT })
  state = applyEvent(state, { ...fixture.at(-1), seq: ++seq })
  state = applyEvent(state, { kind: "provider_notice", seq: ++seq, turn_id: fixture[0].turn_id, at: AT, level: "info", text: "Old background work settled" })
  const before = group(state.blocks)
  const oldBlocks = state.blocks.slice()
  const transition = { kind: "session_transitioned", seq: ++seq, turn_id: null, at: AT, from: { kind: "omp", instance: "default" }, to: { kind: "omp", instance: "other" }, native_resume: false, text: "Using the receiving account" }
  state = applyEvent(state, transition)
  assert.equal(state.blocks.at(-1).turnId, newerTurn)
  assert.ok(oldBlocks.every((block, index) => state.blocks[index] === block), "existing transcript rows retain their objects")
  const after = group(state.blocks)
  assert.deepEqual(after.map(turn => turn.turnId), before.map(turn => turn.turnId), "no anonymous turn is created")
  assert.equal(after[0], before[0], "the unaffected historical turn stays referentially stable")
  assert.equal(after.find(turn => turn.turnId === newerTurn).answer.text, "Newer exact answer")
  const projectedNotice = seedFromGet({ thread: { id: "thread", last_seq: seq }, transcript: [{ role: "notice", turn_id: newerTurn, seq, at: AT, level: "info", text: transition.text }], pending_approvals: [] }).blocks[0]
  assert.deepEqual(state.blocks.at(-1), projectedNotice, "live notice matches the daemon's reloaded turn attribution")
  const mobile = await import("../../../apps/mobile/src/state/transcript.ts")
  assert.equal(mobile.applyEvent({ ...state, blocks: oldBlocks, lastSeq: seq - 1 }, transition).blocks.at(-1).turnId, newerTurn)
})

test("an account transition clears the old account's limits until the new owner reports them", () => {
  let state = applyEvent(emptyThreadState(), {
    kind: "provider_usage_updated", seq: 1, thread_id: "thread", turn_id: T, at: AT,
    usage: { context: { used_tokens: 100, window_tokens: 1000 }, limits: [{ name: "Weekly", used_percent: 100, window_minutes: 10080, resets_at: 1900000000 }] },
  })
  assert.equal(state.providerUsage.limits[0].used_percent, 100)
  state = applyEvent(state, {
    kind: "session_transitioned", seq: 2, thread_id: "thread", turn_id: null, at: AT,
    from: { kind: "codex", instance: "default" }, to: { kind: "codex", instance: "work" }, native_resume: false, text: "Using work",
  })
  assert.equal(state.providerUsage, undefined)
  state = applyEvent(state, { ...start, seq: 3, thread_id: "thread", turn_id: "new-account-turn", at: AT })
  state = applyEvent(state, {
    kind: "provider_usage_updated", seq: 4, thread_id: "thread", turn_id: "new-account-turn", at: AT,
    usage: { context: { used_tokens: 200, window_tokens: 1000 } },
  })
  assert.equal(state.providerUsage.context.used_tokens, 200)
  assert.deepEqual(state.providerUsage.limits, [], "unknown account usage has no inherited quota windows after sparse context updates")
})

test("a running turn records where its first visual was published; later work keeps its place after it", () => {
  const visual = (id) => ({ id, title: id, height: 400 })
  const events = [
    { ...start, turn_id: T },
    { kind: "tool_call_started", turn_id: T, origin: ROOT, call: readTool("a") },
    { kind: "tool_call_completed", turn_id: T, tool_call_id: "a", output: { content: "ok" }, is_error: false },
    { kind: "html_published", turn_id: T, visual: visual("v1") },
    { kind: "tool_call_started", turn_id: T, origin: ROOT, call: readTool("b") },
    { kind: "html_published", turn_id: T, visual: visual("v2") },
    { kind: "tool_call_started", turn_id: T, origin: ROOT, call: readTool("c") },
  ]
  const grouper = createTurnGrouper()
  let state = emptyThreadState()
  let groups
  events.forEach((event, index) => {
    state = applyEvent(state, { seq: index + 1, thread_id: "thread", at: AT, ...event })
    groups = grouper(state.blocks)
  })
  const [group] = groups
  assert.equal(group.running, true)
  assert.deepEqual(group.visuals.map((block) => block.id), ["v1", "v2"])
  assert.equal(group.visualsAt, 1, "one work block preceded the first visual")
  assert.deepEqual(group.work.map((block) => block.id), ["tool:a", "tool:b", "tool:c"])
  assert.equal(groupTurns(state.blocks)[0].visualsAt, 1, "the incremental grouper and a full rebuild agree")
})

test("a turn without visuals has no visual position", () => {
  const state = applyEvent(emptyThreadState(), { ...start, turn_id: T, seq: 1, thread_id: "thread", at: AT })
  assert.equal(groupTurns(state.blocks)[0].visualsAt, undefined)
})


test("omp /handoff keeps its compaction, as one row, without an empty assistant reply", () => {
  const events = [
    { ...start, message: { parts: [{ type: "text", text: "/handoff" }] } },
    { kind: "provider_notice", level: "info", text: "compacting context" },
    { kind: "assistant_message_completed", message_id: "empty", text: "", thinking: "" },
    { kind: "provider_notice", level: "info", text: "Context compacted" },
    { ...done, terminal_message_id: "empty" },
  ];
  const state = fold(events);
  for (const group of [groupTurns(state.blocks)[0], createTurnGrouper()(state.blocks)[0]]) {
    assert.equal(group.answer, null);
    // The start and the finish are one row that settled in place.
    assert.deepEqual(group.work.map(block => block.text), ["Context compacted"]);
  }
  const reloaded = seedFromGet({ thread: { last_seq: 5 }, notes: [], pending_approvals: [], transcript: [
    { role: "user", id: "u1", turn_id: T, at: AT, seq: 1, message: events[0].message },
    { role: "assistant", id: "empty", turn_id: T, at: AT, seq: 3, text: "", complete: true },
    { role: "notice", turn_id: T, at: AT, seq: 4, level: "info", text: "Context compacted" },
    { role: "turn_end", turn_id: T, at: AT, seq: 5, stop_reason: "completed", usage: USAGE, duration_ms: 5, terminal_message_id: "empty" },
  ] });
  const [group] = groupTurns(reloaded.blocks);
  assert.equal(group.answer, null);
  assert.equal(group.work.at(-1).text, "Context compacted");
});

test("a reasoning-only final message has no empty answer and preserves its thinking", () => {
  const state = fold([start, { kind: "assistant_message_completed", message_id: "thought", text: " ", thinking: "Planning" }, { ...done, terminal_message_id: "thought" }]);
  const [group] = groupTurns(state.blocks);
  assert.equal(group.answer, null);
  assert.equal(group.work[0].thinking, "Planning");
});

// A background subagent's tool call and task updates between two deltas of one
// root message must not cut the message in two Markdown documents.
const launchTool = { id: "launch-1", name: "Agent", input: {}, parent_id: null }
const bgTask = (overrides = {}) => runtimeTask("task-1", { tool_call_id: "launch-1", ...overrides })
const texts = (state) => state.blocks.filter((block) => block.kind === "assistant").map((block) => block.text)

test("a background subagent's tool call and task updates do not split a streamed word", () => {
  const state = fold([
    start,
    { kind: "tool_call_started", call: launchTool, origin: ROOT },
    { kind: "runtime_task_started", task: bgTask() },
    { kind: "assistant_text_delta", message_id: "m1", delta: "\n- Har", origin: ROOT },
    { kind: "tool_call_started", call: readTool("sub-bash"), origin: agentOrigin("task-1") },
    { kind: "runtime_task_updated", task: bgTask() },
    { kind: "runtime_task_updated", task: bgTask() },
    { kind: "assistant_text_delta", message_id: "m1", delta: "nesses that need sign-", origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m1", delta: "in get a dot.", origin: ROOT },
  ])
  assert.deepEqual(texts(state), ["\n- Harnesses that need sign-in get a dot."])
  const [group] = groupTurns(state.blocks)
  assert.equal(group.work.filter((block) => block.kind === "assistant").length, 1)
})

test("completing a message after hidden subagent work keeps one segment and the exact text", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Har", origin: ROOT },
    { kind: "tool_call_started", call: readTool("sub-bash"), origin: agentOrigin("task-1") },
    { kind: "assistant_text_delta", message_id: "m1", delta: "nesses", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "Harnesses and more", thinking: null, origin: ROOT },
  ])
  assert.deepEqual(texts(state), ["Harnesses and more"])
})

test("a root tool call between deltas still splits the message", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Har", origin: ROOT },
    { kind: "tool_call_started", call: readTool("root-read"), origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m1", delta: "nesses", origin: ROOT },
  ])
  assert.deepEqual(texts(state), ["Har", "nesses"])
})

test("a published page, an image-free outside change and usage do not split; a root task does", () => {
  const visual = { id: "v1", title: "t", html: "<p>x</p>", created_at: AT }
  const hidden = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Har", origin: ROOT },
    { kind: "html_published", visual },
    { kind: "provider_usage_updated", usage: { limits: [] } },
    { kind: "assistant_text_delta", message_id: "m1", delta: "nesses", origin: ROOT },
  ])
  assert.deepEqual(texts(hidden), ["Harnesses"])

  const shown = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Har", origin: ROOT },
    { kind: "runtime_task_started", task: runtimeTask("loose") },
    { kind: "assistant_text_delta", message_id: "m1", delta: "nesses", origin: ROOT },
  ])
  assert.deepEqual(texts(shown), ["Har", "nesses"])
})

test("an already split stored transcript renders as one document without remounting", () => {
  // The shape an older daemon projected: two segments of one message with a
  // subagent tool call and its task between them.
  const stored = seedFromGet({
    thread: { id: "t", last_seq: 7 },
    transcript: [
      { role: "user", id: "u1", turn_id: T, seq: 1, message: { parts: [{ type: "text", text: "hi" }] }, at: AT },
      { role: "tool_call", turn_id: T, seq: 2, origin: ROOT, call: launchTool, output_omitted: false, output: null, is_error: false, complete: true, at: AT },
      { role: "assistant", id: "m1", turn_id: T, seq: 3, origin: ROOT, segment: 0, text: "\n- Har", thinking: null, complete: false, at: AT },
      { role: "tool_call", turn_id: T, seq: 4, origin: agentOrigin("task-1"), call: readTool("sub-bash"), output_omitted: false, output: null, is_error: false, complete: false, at: AT },
      { role: "runtime_task", turn_id: T, seq: 5, task: bgTask(), at: AT },
      { role: "assistant", id: "m1", turn_id: T, seq: 6, origin: ROOT, segment: 1, text: "nesses that need sign-in", thinking: null, complete: false, at: AT },
    ],
    pending_approvals: [],
  })
  assert.equal(stored.blocks.filter((block) => block.kind === "assistant").length, 2)
  const grouper = createTurnGrouper()
  const [group] = grouper(stored.blocks)
  const assistants = group.work.filter((block) => block.kind === "assistant")
  assert.equal(assistants.length, 1)
  assert.equal(assistants[0].text, "\n- Harnesses that need sign-in")
  assert.equal(assistants[0].id, "m1#0", "the row keeps the first piece's key")
  assert.equal(group.liveTextId, "m1#0")
  // Nothing about the join changes the stored blocks, and unchanged turns reuse it.
  assert.equal(stored.blocks.filter((block) => block.kind === "assistant")[1].text, "nesses that need sign-in")
  assert.equal(assistants[0], groupTurns(stored.blocks)[0].work.find((block) => block.kind === "assistant"))

  // A drawn row between the pieces keeps them apart.
  const apart = stored.blocks.map((block) => (block.kind === "tool" && block.call.id === "sub-bash" ? { ...block, origin: ROOT } : block))
  assert.equal(groupTurns(apart)[0].work.filter((block) => block.kind === "assistant").length, 2)
})

test("a revert discards its target turn and every turn that had already run after it", () => {
  const turn = (turnId, n) => [
    { turn_id: turnId, kind: "turn_started", message_id: `u${n}`, message: { parts: [{ type: "text", text: `turn ${n}` }] } },
    { turn_id: turnId, ...done },
  ]
  const state = fold([
    ...turn("turn-1", 1),
    ...turn("turn-2", 2),
    ...turn("turn-3", 3),
    { turn_id: "turn-2", kind: "workspace_reverted", to_turn_id: "turn-2", commit: "abc" },
  ])
  const groups = groupTurns(state.blocks)
  assert.deepEqual(groups.map((g) => [g.turnId, g.discarded]), [
    ["turn-1", false],
    ["turn-2", true],
    ["turn-3", true],
  ])
  // The revert marker stays on the target turn alone.
  assert.equal(groups[1].reverted?.commit, "abc")
  assert.equal(groups[2].reverted, null)
})

test("work started after a revert is new work, not discarded", () => {
  const turn = (turnId, n) => [
    { turn_id: turnId, kind: "turn_started", message_id: `u${n}`, message: { parts: [{ type: "text", text: `turn ${n}` }] } },
    { turn_id: turnId, ...done },
  ]
  const state = fold([
    ...turn("turn-1", 1),
    { turn_id: "turn-1", kind: "workspace_reverted", to_turn_id: "turn-1", commit: "abc" },
    ...turn("turn-2", 2),
  ])
  const groups = groupTurns(state.blocks)
  assert.deepEqual(groups.map((g) => [g.turnId, g.discarded]), [
    ["turn-1", true],
    ["turn-2", false],
  ])
})

test("a fork boundary lands as a marker on the copied turn, live and seeded", () => {
  const turn = (turnId, n) => [
    { turn_id: turnId, kind: "turn_started", message_id: `u${n}`, message: { parts: [{ type: "text", text: `turn ${n}` }] } },
    { turn_id: turnId, ...done },
  ]
  const forked = {
    turn_id: "turn-1",
    kind: "thread_forked",
    source_thread_id: "source-thread",
    source_turn_id: "turn-1",
    source_title: "Original",
    conversation: "native",
    environment: "worktree",
  }
  const state = fold([...turn("turn-1", 1), forked, ...turn("turn-2", 2)])
  const groups = groupTurns(state.blocks)
  const marker = groups[0].markers?.find((block) => block.kind === "forked")
  assert.equal(marker?.sourceThreadId, "source-thread")
  assert.equal(marker?.sourceTitle, "Original")
  assert.equal(marker?.conversation, "native")
  assert.equal(marker?.environment, "worktree")
  assert.equal(groups[1].markers, undefined, "the fork's own turns carry no boundary")

  const seeded = seedFromGet({
    thread: { id: "t", last_seq: 3 },
    transcript: [
      { role: "user", id: "u1", turn_id: "turn-1", seq: 1, message: { parts: [{ type: "text", text: "hi" }] }, at: AT },
      {
        role: "forked",
        turn_id: "turn-1",
        seq: 3,
        source_thread_id: "source-thread",
        source_turn_id: "turn-1",
        source_title: "Original",
        conversation: "reconstructed",
        environment: "local",
        at: AT,
      },
    ],
    pending_approvals: [],
  })
  const seededMarker = groupTurns(seeded.blocks)[0].markers?.find((block) => block.kind === "forked")
  assert.equal(seededMarker?.conversation, "reconstructed")
  assert.equal(seededMarker?.environment, "local")
})

test("the cached grouper flips a later turn to discarded when the revert lands", () => {
  const turn = (turnId, n) => [
    { turn_id: turnId, kind: "turn_started", message_id: `u${n}`, message: { parts: [{ type: "text", text: `turn ${n}` }] } },
    { turn_id: turnId, ...done },
  ]
  const before = fold([...turn("turn-1", 1), ...turn("turn-2", 2)])
  const grouper = createTurnGrouper()
  const first = grouper(before.blocks)
  assert.equal(first[1].discarded, false)
  const after = applyEvent(before, { seq: 99, turn_id: "turn-1", at: AT, kind: "workspace_reverted", to_turn_id: "turn-1", commit: "abc" })
  const second = grouper(after.blocks)
  assert.equal(second[0].discarded, true)
  assert.equal(second[1].discarded, true)
  // A fresh group object, so a memoized turn row re-renders with the discarded card.
  assert.notEqual(second[1], first[1])
})

test("a send's agent-update wait is never a transcript row; a finished update is a line after the turn it followed", () => {
  const events = [
    { turn_id: "turn-1", ...start },
    { turn_id: "turn-1", ...done },
    { turn_id: null, kind: "send_waiting_for_agent_update", message_id: "u2", provider: "codex", text: "Codex is updating." },
    { turn_id: null, kind: "send_agent_update_wait_ended", message_id: "u2", provider: "codex", outcome: "succeeded", text: "done" },
    { turn_id: "turn-2", ...start, message_id: "u2" },
    { turn_id: "turn-2", ...done },
  ];
  let state = emptyThreadState();
  events.forEach((event, i) => { state = applyEvent(state, { seq: i + 1, at: AT, ...event }); });
  assert.deepEqual(state.blocks.map((block) => block.kind), ["user", "turn_end", "agent_updated", "user", "turn_end"]);
  assert.equal(state.lastSeq, 6);
  const groups = groupTurns(state.blocks);
  assert.deepEqual(groups[0].markers?.map((block) => [block.kind, block.provider]), [["agent_updated", "codex"]]);
  assert.equal(groups[1].work.some((block) => block.kind === "agent_updated"), false);
});

test("a permission or branch change is a line after the turn it followed, live and replayed", async () => {
  const { permissionChangeText, branchChangeText } = await import("../src/transcript.ts");
  const change = { permission_mode: "full-access", previous_permission_mode: "supervised", branch: "feat/login", previous_branch: "main" };
  let live = emptyThreadState();
  [{ turn_id: "turn-1", ...start }, { turn_id: "turn-1", ...done }, { turn_id: null, kind: "turn_context_changed", ...change }]
    .forEach((event, i) => { live = applyEvent(live, { seq: i + 1, at: AT, ...event }); });
  const replayed = seedFromGet({
    thread: { id: "t", last_seq: 3 },
    transcript: [
      { role: "user", id: "u1", turn_id: "turn-1", seq: 1, message: start.message, at: AT },
      { role: "turn_summary", turn_id: "turn-1", seq: 2, stop_reason: "completed", usage: USAGE, cost_usd: null, duration_ms: 5, terminal_message_id: null, at: AT, error: null },
      { role: "context_changed", turn_id: "turn-1", seq: 3, ...change, at: AT },
    ],
    pending_approvals: [],
  });
  for (const state of [live, replayed]) {
    const groups = groupTurns(state.blocks);
    for (const group of groups) {
      const marker = group.markers?.find((block) => block.kind === "context_changed");
      if (!marker) continue;
      assert.equal(permissionChangeText(marker), "Ask before acting → Full access");
      assert.equal(branchChangeText(marker), "Now on feat/login");
    }
  }
  assert.ok(live.blocks.some((block) => block.kind === "context_changed"));
  assert.ok(replayed.blocks.some((block) => block.kind === "context_changed"));
});

test("an agent update that did not finish leaves no line", () => {
  const state = fold([
    start,
    done,
    { kind: "send_waiting_for_agent_update", message_id: "u2", provider: "codex", text: "Codex is updating." },
    { kind: "send_agent_update_wait_ended", message_id: "u2", provider: "codex", outcome: "failed", text: "failed" },
  ]);
  assert.deepEqual(state.blocks.map((block) => block.kind), ["user", "turn_end"]);
});

test("unmarked consecutive tail assistant messages merge into one delivered answer", async () => {
  const main = "Inspected production state — **no data was modified**.";
  const tail = "\n\nBackground `git log` check finished (`f52b70fb33`).";
  const events = [
    start,
    { kind: "tool_call_started", call: readTool("inspect-1"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "inspect-1", output: "ok", is_error: false },
    { kind: "assistant_thinking_delta", message_id: "m1", delta: "Checking SQL safety.", origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m1", delta: main, origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m2", delta: tail, origin: ROOT },
    { ...done, terminal_message_id: null },
  ];
  const live = fold(events);
  const reloaded = seedFromGet({
    thread: { id: "t", last_seq: 7 },
    transcript: [
      { role: "user", id: "u1", turn_id: T, seq: 1, message: start.message, at: AT },
      { role: "tool_call", turn_id: T, seq: 2, origin: ROOT, call: readTool("inspect-1"), output: "ok", is_error: false, complete: true, at: AT },
      { role: "assistant", id: "m1", turn_id: T, seq: 4, origin: ROOT, segment: 0, text: main, thinking: "Checking SQL safety.", complete: true, at: AT },
      { role: "assistant", id: "m2", turn_id: T, seq: 6, origin: ROOT, segment: 0, text: tail, thinking: null, complete: true, at: AT },
      { role: "turn_summary", turn_id: T, seq: 7, stop_reason: "completed", usage: USAGE, cost_usd: null, duration_ms: 5, terminal_message_id: null, at: AT, error: null },
    ],
    pending_approvals: [],
  });
  for (const state of [live, reloaded]) {
    for (const [group] of [groupTurns(state.blocks), createTurnGrouper()(state.blocks)]) {
      assert.equal(group.answer?.text, `${main}${tail}`);
      assert.equal(group.answer?.thinking, "");
      assert.deepEqual(
        group.work.map((b) => (b.kind === "tool" ? `tool:${b.call.id}` : `${b.kind}:${b.thinking}:${b.text}`)),
        ["tool:inspect-1", "assistant:Checking SQL safety.:"],
      );
    }
  }
  const { createTurnRows } = await import("../../../apps/mobile/src/state/turnRows.ts");
  const rows = createTurnRows("t")(live.blocks, new Set());
  const mobileAnswer = rows.find((row) => row.kind === "block" && row.block.kind === "assistant");
  assert.equal(mobileAnswer?.block.text, `${main}${tail}`);
  const expanded = createTurnRows("t")(live.blocks, new Set([T]));
  assert.equal(
    expanded.filter((row) => row.kind === "block" && row.block.kind === "assistant" && row.block.text.trim()).length,
    1,
    "no chat text remains folded inside mobile's work disclosure",
  );
});

test("unmarked tail join inserts paragraph separation and keeps intermediate thinking in work", () => {
  const state = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "First paragraph.", origin: ROOT },
    { kind: "assistant_thinking_delta", message_id: "m-think", delta: "Reviewing wakeup.", origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m2", delta: "Second paragraph.", origin: ROOT },
    { ...done, terminal_message_id: null },
  ]);
  const [group] = groupTurns(state.blocks);
  assert.equal(group.answer?.text, "First paragraph.\n\nSecond paragraph.");
  assert.deepEqual(
    group.work.map((b) => (b.kind === "assistant" ? `thinking:${b.thinking}:text:${b.text}` : b.kind)),
    ["thinking:Reviewing wakeup.:text:"],
  );
});

test("tail merge guards keep root tools, explicit terminal ids, and post-turn continuations separate", () => {
  // 1. A root tool call between two unmarked assistant messages keeps the first in work.
  const withTool = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Checking files.", origin: ROOT },
    { kind: "tool_call_started", call: readTool("r1"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "r1", output: null, is_error: false },
    { kind: "assistant_text_delta", message_id: "m2", delta: "Found it.", origin: ROOT },
    { ...done, terminal_message_id: null },
  ]);
  const [toolGroup] = groupTurns(withTool.blocks);
  assert.equal(toolGroup.answer?.text, "Found it.");
  assert.deepEqual(
    toolGroup.work.map((b) => (b.kind === "assistant" ? `assistant:${b.text}` : `tool:${b.call.id}`)),
    ["assistant:Checking files.", "tool:r1"],
  );

  // 2. An explicit terminal_message_id keeps an earlier adjacent message in work.
  const explicit = fold([
    start,
    { kind: "assistant_text_delta", message_id: "m1", delta: "Interim note.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m1", text: "Interim note.", thinking: null, origin: ROOT },
    { kind: "assistant_text_delta", message_id: "m2", delta: "Final answer.", origin: ROOT },
    { kind: "assistant_message_completed", message_id: "m2", text: "Final answer.", thinking: null, origin: ROOT },
    { ...done, terminal_message_id: "m2" },
  ]);
  const [explicitGroup] = groupTurns(explicit.blocks);
  assert.equal(explicitGroup.answer?.text, "Final answer.");
  assert.deepEqual(
    explicitGroup.work.filter((b) => b.kind === "assistant").map((b) => b.text),
    ["Interim note."],
  );

  // 3. An unscoped post-turn continuation (seq > end.seq) is its own segment;
  // the settled segment keeps its provisional answer.
  const postTurn = fold([
    start,
    { kind: "assistant_text_delta", message_id: "waiting", delta: "Waiting for task.", origin: ROOT },
    { ...done, terminal_message_id: null },
    { kind: "assistant_message_completed", turn_id: null, message_id: "follow-up", text: "Final result.", thinking: null, origin: ROOT },
  ]);
  const postGroups = groupTurns(postTurn.blocks);
  assert.equal(postGroups.length, 2);
  assert.equal(postGroups[0].answer?.text, "Waiting for task.");
  assert.deepEqual(
    postGroups[1].work.filter((b) => b.kind === "assistant").map((b) => b.text),
    ["Final result."],
  );
});

test("a plan-approved mode change leaves Plan only from a Plan composer", () => {
  const thread = (interaction_mode) => ({ kind: "thread_updated", thread: { id: "t", interaction_mode } })
  const flip = { kind: "interaction_mode_changed", mode: "default", reason: "plan_approved" }
  assert.equal(fold([thread("plan"), flip]).thread.interaction_mode, "default")
  assert.equal(fold([thread("debug"), flip]).thread.interaction_mode, "debug", "a non-Plan selection is untouched")
  assert.equal(fold([thread("plan")]).thread.interaction_mode, "plan", "no flip without the daemon's reason")
})

test("a hydrated user row keeps the interaction mode its turn ran in", () => {
  const state = seedFromGet({
    thread: { id: "t", last_seq: 1 },
    transcript: [
      { role: "user", id: "u1", turn_id: T, seq: 1, message: { parts: [{ type: "text", text: "plan it" }] }, at: AT, interaction_mode: "plan" },
    ],
    pending_approvals: [],
  })
  assert.equal(state.blocks[0].interactionMode, "plan")
})

test("a thread goal folds into state, never a transcript row, and clears", () => {
  const goal = { text: "Ship it", revision: 1, updated_at: "2026-12-17T00:00:00Z" }
  const set = fold([{ kind: "thread_goal_updated", goal }])
  assert.deepEqual(set.goal, goal)
  assert.deepEqual(set.blocks, [], "no row for the goal")
  const paused = fold([{ kind: "thread_goal_updated", goal }, { kind: "thread_goal_updated", goal: { ...goal, paused: true, revision: 2 } }])
  assert.equal(paused.goal.paused, true)
  const cleared = fold([{ kind: "thread_goal_updated", goal }, { kind: "thread_goal_updated" }])
  assert.equal(cleared.goal, null)
})

test("a retried message supersedes its old copy and intervening errors", () => {
  const shape = (state) =>
    state.blocks.map((block) =>
      block.kind === "user" ? `user:${block.turnId}` : block.kind === "turn_end" ? `error:${block.error}` : block.kind,
    )
  const started = (turn_id) => ({ turn_id, kind: "turn_started", message_id: "u1", message: { parts: [{ type: "text", text: "look" }] } })
  const failed = (turn_id, error) => ({ turn_id, kind: "turn_failed", error })
  // Written, refused as too large, written again on the retry, and the
  // retry fails too: one question, the latest error.
  assert.deepEqual(shape(fold([started("t1"), failed("t1", "too large"), started("t2"), failed("t2", "compaction failed")])), [
    "user:t2",
    "error:compaction failed",
  ])
  // A repeated failure of one turn keeps only its latest error.
  assert.deepEqual(shape(fold([started("t1"), failed("t1", "one"), failed("t1", "two")])), ["user:t1", "error:two"])
  // A split batch reaching back behind a newer question touches nothing.
  const later = { turn_id: "t3", kind: "turn_started", message_id: "u2", message: { parts: [{ type: "text", text: "next" }] } }
  assert.deepEqual(shape(fold([started("t1"), failed("t1", "too large"), later, started("t2")])), [
    "user:t1",
    "error:too large",
    "user:t3",
  ])
})

test("numbered provider retries distinguish capacity from a dropped link without echoing details", () => {
  const text = "Reconnecting... 2/5 (retrying)"
  const notice = (error, willRetry = true) => fold([start, {
    kind: "provider_notice", level: "warning", text, data: { willRetry, error },
  }]).blocks.at(-1).text
  const disconnected = { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }
  const capacity = { ...disconnected, additionalDetails: "Selected model is at capacity. Private details" }
  assert.equal(notice(capacity), "Selected model is at capacity. Retrying (2/5)")
  assert.equal(notice({ codexErrorInfo: "serverOverloaded" }), "Provider is overloaded. Retrying (2/5)")
  assert.equal(notice(disconnected), text)
  assert.equal(notice(capacity, false), text)
})

test("a result unknown mark folds live, seeds from history, and a real result clears it", () => {
  const live = fold([
    start,
    { kind: "tool_call_started", call: readTool("read-1"), origin: ROOT },
    { kind: "tool_call_completed", tool_call_id: "read-1", output: "The agent exited before finishing this tool call.", is_error: true, result_unknown: true },
  ])
  assert.equal(live.blocks.find((block) => block.kind === "tool").resultUnknown, true)
  const replayed = applyEvent(live, { seq: 99, turn_id: T, at: AT, kind: "tool_call_completed", tool_call_id: "read-1", output: "done", is_error: false })
  assert.equal(replayed.blocks.find((block) => block.kind === "tool").resultUnknown, false)
  const seeded = seedFromGet({
    thread: { id: "t", last_seq: 2 },
    transcript: [
      { role: "tool_call", turn_id: T, seq: 2, origin: ROOT, call: readTool("read-1"), output: "unknown", is_error: true, result_unknown: true, complete: true, at: AT },
    ],
    pending_approvals: [],
  })
  assert.equal(seeded.blocks[0].resultUnknown, true)
})

test("streaming across a rewind keeps late text out of the replacement turn", () => {
  let state = emptyThreadState()
  const send = (turn_id, kind, delta) => {
    state = applyEvent(state, { at: AT, seq: state.lastSeq + 1, turn_id, kind, message_id: "shared", origin: ROOT, delta })
  }
  send("old", "assistant_text_delta", "before")
  send("old", "assistant_text_delta", " rewind")
  state = applyEvent(state, { at: AT, seq: 3, turn_id: "old", kind: "workspace_reverted", removed_turn_ids: ["old"], commit: "rev" })
  send("old", "assistant_text_delta", " dropped")
  send("new", "assistant_thinking_delta", "reason")
  send("new", "assistant_text_delta", "after")
  send("old", "assistant_text_delta", " stale")
  send("new", "assistant_text_delta", " rewind")
  assert.equal(state.lastSeq, 8)
  assert.deepEqual(state.blocks.filter(b => b.kind === "assistant").map(b => b.text), ["before rewind", "after rewind"])
})
