import test from "node:test"
import assert from "node:assert/strict"
import { planProgress, planReader, planStepLabel } from "../src/plan.ts"

let seq = 0
const tool = (name, input, extra = {}) => ({
  kind: "tool", id: `tool:${++seq}`, turnId: "turn-1", at: "", seq, origin: { kind: "root" },
  call: { id: String(seq), name, input }, stream: "", output: null, isError: false, complete: true, ...extra,
})
// The payloads Claude Code 2.1.354 sends, as `claude.rs` stores them.
const create = (id, subject, extra = {}) => tool("TaskCreate", { subject, description: subject, activeForm: `${subject} now` }, {
  output: { content: `Task #${id} created successfully: ${subject}`, structured: { task: { id: String(id), subject } } }, ...extra,
})
const update = (taskId, status, extra = {}) => tool("TaskUpdate", { taskId: String(taskId), status }, extra)
const read = (...blocks) => planReader()(blocks)
const shape = (plan) => plan?.steps.map((step) => [step.text, step.status])

test("whole-list tools show their latest list", () => {
  assert.deepEqual(shape(read(
    tool("update_plan", { plan: [{ step: "Look", status: "inProgress" }, { step: "Fix", status: "pending" }] }),
    tool("update_plan", { plan: [{ step: "Look", status: "completed" }, { step: "Fix", status: "inProgress" }] }),
  )), [["Look", "done"], ["Fix", "running"]])
  assert.deepEqual(shape(read(tool("TodoWrite", { todos: [{ content: "Look", status: "in_progress", activeForm: "Looking" }, { content: " " }] }))), [["Look", "running"]])
  assert.deepEqual(shape(read(tool("plan", { entries: [{ content: "Look", status: "completed" }] }))), [["Look", "done"]])
  assert.equal(read(tool("update_plan", { plan: [{ step: "Look" }] }), tool("update_plan", { plan: [] })), null, "an emptied list is no plan")
})

test("Claude's one-call-per-item tasks build one list", () => {
  const plan = read(create(1, "Read"), create(2, "Write"), create(3, "Drop"), update(1, "completed"), update(2, "in_progress"), update(3, "deleted"))
  assert.deepEqual(shape(plan), [["Read", "done"], ["Write", "running"]])
  assert.equal(planStepLabel(plan.steps[0]), "Read")
  assert.equal(planStepLabel(plan.steps[1]), "Write now")
})

test("tasks created in parallel take the next numbers until they are answered", () => {
  const waiting = { output: null, complete: false }
  assert.deepEqual(shape(read(create(1, "Read", waiting), create(2, "Write", waiting), update(2, "in_progress"))), [["Read", "pending"], ["Write", "running"]])
  // Without the structured result (several results in one message) the number is read from the words.
  assert.deepEqual(shape(read(create(7, "Late", { output: { content: "Task #7 created successfully: Late" } }), update(7, "completed"))), [["Late", "done"]])
})

test("a finished list makes way for the next turn's, an unfinished one carries on", () => {
  const later = { turnId: "turn-2" }
  assert.deepEqual(shape(read(create(1, "Old"), update(1, "completed"), create(2, "New", later))), [["New", "pending"]])
  assert.deepEqual(shape(read(create(1, "Old"), create(2, "New", later))), [["Old", "pending"], ["New", "pending"]])
  assert.deepEqual(shape(read(create(1, "Old"), update(1, "completed"), create(2, "Same turn"))), [["Old", "done"], ["Same turn", "pending"]])
  assert.deepEqual(shape(read(create(1, "Old session"), create(2, "Unfinished"), create(1, "New session", later))), [["New session", "pending"]])
  assert.equal(read(create(1, "Old"), update(1, "in_progress", later)).turnId, "turn-2", "an update counts as this turn's work")
})

test("other calls never touch the plan", () => {
  const plan = create(1, "Read")
  for (const other of [
    tool("mcp__koko__koko_task_create", { subject: "Board task" }),
    tool("Task", { description: "A subagent" }),
    tool("TaskList", {}),
    create(2, "Subagent's", { origin: { kind: "subagent", id: "a" } }),
    create(2, "Refused", { isError: true }),
    update(9, "completed"),
  ]) assert.deepEqual(shape(read(plan, other)), [["Read", "pending"]], other.call.name)
  assert.equal(read(plan, { kind: "session_cleared", id: "c", turnId: "turn-1", at: "", seq: 99 }), null)
})

test("the reader keeps its result while other blocks stream", () => {
  const select = planReader()
  const step = create(1, "Read")
  const first = select([step])
  assert.equal(select([step, { kind: "assistant", id: "a", turnId: "turn-1", text: "…" }]), first)
  assert.notEqual(select([step, update(1, "completed")]), first)
})

test("progress names the running step, else the next one", () => {
  const steps = [{ id: "1", text: "a", status: "done" }, { id: "2", text: "b", status: "pending" }, { id: "3", text: "c", status: "running" }]
  assert.deepEqual([planProgress(steps).done, planProgress(steps).total, planProgress(steps).current.text], [1, 3, "c"])
  assert.equal(planProgress(steps.slice(0, 2)).current.text, "b")
  assert.equal(planProgress(steps.slice(0, 1)).current, null)
})
