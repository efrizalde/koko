import { canStopDelegation, childStartedAt, childState, type ChildPhase } from '../../../../packages/koko-client/src/delegations.ts'
import { orchestrationTool, parseDelegateInput, parseDelegateResult } from '../../../../packages/koko-client/src/orchestrationTools.ts'
import { subagentPhase } from '../../../../packages/koko-client/src/subagents.ts'
import { buildWorkHierarchy, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { PendingRequestKind, RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { chunkWork, isDelegationLaunchBlock } from '../shared/lib/workChunks.ts'

export interface WorkflowAgent {
  id: string
  title: string
  startedAt: number
  thread?: Thread
  task?: RuntimeTask
  parent?: string
  waitedOn?: boolean
}

export function agentState({ thread, task }: Pick<WorkflowAgent, 'thread' | 'task'>, pending?: PendingRequestKind | null) {
  const native = task && (!thread || Date.parse(task.updated_at) > Date.parse(thread.updated_at)) ? task : thread?.subagent
  if (!native) return { ...childState(thread!, pending), canStop: canStopDelegation(thread!), native }
  const phase: ChildPhase = native.status === 'waiting' ? 'waiting' : subagentPhase(native.status)
  const word = native.status === 'pending' ? 'Starting' : native.status === 'running' ? native.backgrounded ? 'In background' : 'Working'
    : native.status === 'completed' ? 'Done' : native.status[0]!.toUpperCase() + native.status.slice(1)
  const canStop = (phase === 'working' || phase === 'waiting') && native.status !== 'stopping' && (native.capabilities?.stop ?? task?.capabilities.stop) !== false
  return { phase, word, canStop, native }
}

export function agentWorkflow(ownerId: string, descendants: readonly Thread[], tasks: readonly RuntimeTask[], blocks: readonly Block[]) {
  const agents: WorkflowAgent[] = []
  const byThread = new Map<string, WorkflowAgent>()
  const byOperation = new Map<string, WorkflowAgent>()
  const byDelegation = new Map<string, WorkflowAgent>()
  const byTask = new Map<string, WorkflowAgent>()
  const byTool = new Map<string, WorkflowAgent>()
  for (const thread of descendants) {
    const agent = { id: thread.id, title: thread.title || 'Untitled agent', thread, startedAt: childStartedAt(thread) }
    byThread.set(thread.id, agent)
    if (thread.delegation) {
      byDelegation.set(thread.delegation.task_id, agent)
      byOperation.set(thread.delegation.operation_id, agent)
    } else if (thread.subagent) {
      if (thread.subagent.root_thread_id === ownerId) {
        byTask.set(thread.subagent.task_id, agent)
        if (thread.subagent.tool_call_id) byTool.set(thread.subagent.tool_call_id, agent)
      }
    } else continue
    agents.push(agent)
  }
  const tasksByTool = new Map<string, RuntimeTask>()
  for (const task of tasks) {
    if (task.kind !== 'agent' || task.thread_id !== ownerId) continue
    let agent = byTask.get(task.id)
    if (!agent) {
      agent = { id: `task:${task.id}`, title: task.title || 'Untitled agent', task, startedAt: Date.parse(task.started_at) }
      byTask.set(task.id, agent)
      agents.push(agent)
    } else agent.task = task
    if (task.tool_call_id) {
      tasksByTool.set(task.tool_call_id, task)
      byTool.set(task.tool_call_id, agent)
    }
  }
  for (const agent of agents) {
    const parent = agent.task?.parent_id ? byTask.get(agent.task.parent_id) : undefined
    const launcher = parent ?? (agent.thread?.parent_thread_id ? byThread.get(agent.thread.parent_thread_id) : undefined)
    if (launcher && launcher !== agent) agent.parent = launcher.title
  }

  const groups = new Map<WorkflowAgent, WorkflowAgent[]>()
  let waitingForAgents = false
  const work = new Map<string, Block[]>()
  for (const block of blocks) {
    const turn = work.get(block.turnId)
    if (turn) turn.push(block)
    else if (block.kind === 'runtime_task' && byTask.has(block.task.id)
      || block.kind === 'tool' && (byTool.has(block.call.id) || isDelegationLaunchBlock(block))) work.set(block.turnId, [block])
    if (block.kind !== 'tool' || block.complete || block.isError || block.origin.kind !== 'root' || orchestrationTool(block.call.name) !== 'agent_wait') continue
    const input = block.call.input
    const ids = input && typeof input === 'object' && 'task_ids' in input ? input.task_ids : undefined
    if (ids == null) waitingForAgents = true
    if (!Array.isArray(ids)) continue
    for (const id of ids) {
      const target = byDelegation.get(id)
      if (target?.thread?.delegation?.status === 'running') target.waitedOn = true
    }
  }
  for (const turn of work.values()) for (const chunk of chunkWork(buildWorkHierarchy(turn).roots, tasksByTool)) {
    if (chunk.kind === 'tools' || (chunk.kind === 'single' && !isDelegationLaunchBlock(chunk.block))) continue
    const members: WorkflowAgent[] = []
    for (const block of chunk.kind === 'single' ? [chunk.block] : chunk.blocks) {
      let agent: WorkflowAgent | undefined
      if (block.kind === 'runtime_task') agent = byTask.get(block.task.id)
      else if (block.kind === 'tool' && isDelegationLaunchBlock(block)) {
        const result = parseDelegateResult(block.output)
        const input = block.call.input
        const operation = !block.isError && parseDelegateInput(input).operationId
        agent = result ? byDelegation.get(result.taskId) : operation ? byOperation.get(operation) : undefined
        if (!agent && result && !result.machine) {
          const local = byThread.get(result.threadId)
          if (local?.thread?.delegation) agent = local
        }
        if (agent?.thread?.delegation?.status === 'running' && !block.complete && input && typeof input === 'object' && 'mode' in input && input.mode === 'wait') agent.waitedOn = true
      } else if (block.kind === 'tool') agent = byTool.get(block.call.id)
      if (agent && !groups.has(agent)) {
        members.push(agent)
        groups.set(agent, members)
      }
    }
  }
  agents.sort((a, b) => a.startedAt - b.startedAt)
  const launches: WorkflowAgent[][] = []
  let done = 0, failed = 0, stopped = 0
  for (const agent of agents) {
    const members = groups.get(agent)
    if (!members || members[0] === agent) launches.push(members ?? [agent])
    const { phase } = agentState(agent)
    if (phase === 'done') done++
    if (phase === 'failed') failed++
    if (phase === 'stopped') stopped++
  }
  return { launches, total: agents.length, done, failed, stopped, waitingForAgents }
}
