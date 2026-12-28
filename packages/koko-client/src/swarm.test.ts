import { describe, expect, test } from "bun:test"
import {
  filterSwarmMessages,
  isSwarmRoleWorker,
  isSwarmToolName,
  parseSwarmBoardCommand,
  sortSwarmMembers,
  supportsThreadSwarm,
  swarmChipLabel,
  swarmHasWorking,
  swarmMemberCounts,
  swarmStatusSummary,
} from "./swarm.ts"
import { THREAD_SWARM_FEATURE, type SwarmMember, type SwarmMessage, type ThreadSwarmSnapshot } from "./types.ts"

const member = (overrides: Partial<SwarmMember> & { name: string }): SwarmMember => ({
  role: "worker",
  conversation_id: `conv-${overrides.name}`,
  status: "waiting",
  ...overrides,
})

const message = (overrides: Partial<SwarmMessage> & { seq: number; agent: string; text: string }): SwarmMessage => ({
  channel: "main",
  ...overrides,
})

const snapshot = (members: SwarmMember[], attentionCount = 0): ThreadSwarmSnapshot => ({
  id: "swarm-1",
  title: "Parallel audit",
  provider: "antigravity",
  members,
  attention: Array.from({ length: attentionCount }, (_, i) => ({
    id: `att-${i}`,
    kind: "error" as const,
    text: `Issue ${i}`,
  })),
})

describe("swarm helpers", () => {
  test("supportsThreadSwarm checks the daemon feature flag", () => {
    expect(supportsThreadSwarm([THREAD_SWARM_FEATURE])).toBe(true)
    expect(supportsThreadSwarm(["other.v1"])).toBe(false)
    expect(supportsThreadSwarm(null)).toBe(false)
  })

  test("isSwarmToolName recognizes swarm tools with or without prefixes", () => {
    expect(isSwarmToolName("swarm")).toBe(true)
    expect(isSwarmToolName("default_api:swarm_wait")).toBe(true)
    expect(isSwarmToolName("agy.post_message")).toBe(true)
    expect(isSwarmToolName("read_board")).toBe(true)
    expect(isSwarmToolName("read_file")).toBe(false)
  })

  test("counts, summary, chip label, and role helpers reflect live members", () => {
    const swarm = snapshot([
      member({ name: "coordinator", role: "coordinator", status: "waiting" }),
      member({ name: "backend", status: "working" }),
      member({ name: "ui", status: "killed" }),
    ], 1)

    expect(isSwarmRoleWorker(swarm.members![0]!)).toBe(false)
    expect(isSwarmRoleWorker(swarm.members![1]!)).toBe(true)
    expect(swarmMemberCounts(swarm)).toEqual({
      total: 3,
      live: 2,
      working: 1,
      waiting: 1,
      killed: 1,
      attention: 1,
    })
    expect(swarmHasWorking(swarm)).toBe(true)
    expect(swarmStatusSummary(swarm)).toBe("2 members · 1 working · 1 need attention · 1 stopped")
    expect(swarmChipLabel(swarm)).toBe("Swarm · 1 working")

    const idle = snapshot([member({ name: "coordinator", role: "coordinator", status: "waiting" })], 2)
    expect(swarmHasWorking(idle)).toBe(false)
    expect(swarmChipLabel(idle)).toBe("Swarm · 2 alert")
    expect(swarmChipLabel(snapshot([member({ name: "coordinator", role: "coordinator" })]))).toBe("Swarm · 1")
    expect(swarmStatusSummary(snapshot([]))).toBe("No members yet")
  })

  test("sortSwarmMembers places coordinator first, then working, waiting, and killed", () => {
    const sorted = sortSwarmMembers([
      member({ name: "zeta", status: "killed" }),
      member({ name: "beta", status: "waiting" }),
      member({ name: "alpha", status: "working" }),
      member({ name: "coord", role: "coordinator", status: "waiting" }),
      member({ name: "gamma", status: "working" }),
    ])
    expect(sorted.map((m) => m.name)).toEqual(["coord", "alpha", "gamma", "beta", "zeta"])
  })

  test("filterSwarmMessages filters by channel, member/mention, and query", () => {
    const messages = [
      message({ seq: 1, agent: "coordinator", text: "@backend build the RPC", channel: "main", mentions: ["backend"] }),
      message({ seq: 2, agent: "backend", text: "Done with schema", channel: "api" }),
      message({ seq: 3, agent: "coordinator", text: "Status check", channel: "main", all: true }),
    ]
    expect(filterSwarmMessages(messages, { channel: "api" }).map((m) => m.seq)).toEqual([2])
    expect(filterSwarmMessages(messages, { member: "backend" }).map((m) => m.seq)).toEqual([1, 2, 3])
    expect(filterSwarmMessages(messages, { query: "schema" }).map((m) => m.seq)).toEqual([2])
    expect(filterSwarmMessages(messages, { channel: "main", query: "rpc" }).map((m) => m.seq)).toEqual([1])
  })

  test("parseSwarmBoardCommand only matches exact /swarm board", () => {
    expect(parseSwarmBoardCommand("/swarm board")).toBe(true)
    expect(parseSwarmBoardCommand("  /SWARM   Board  ")).toBe(true)
    expect(parseSwarmBoardCommand("/swarm")).toBe(false)
    expect(parseSwarmBoardCommand("/swarm audit the parser")).toBe(false)
    expect(parseSwarmBoardCommand("/swarm board please")).toBe(false)
  })
})
