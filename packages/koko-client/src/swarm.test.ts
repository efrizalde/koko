import { describe, expect, test } from "bun:test"
import {
  clipConstellationEdge,
  computeConstellationLayout,
  deriveSwarmEdges,
  deriveWorkstreamProgress,
  filterSwarmMessages,
  formatAttentionKind,
  formatSwarmSteerPrompt,
  isSwarmRoleWorker,
  isSwarmToolName,
  parseSwarmBoardCommand,
  pluralizeSwarmUnit,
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

  test("pluralizeSwarmUnit and formatAttentionKind produce clean copy", () => {
    expect(pluralizeSwarmUnit(1, "post")).toBe("1 post")
    expect(pluralizeSwarmUnit(3, "post")).toBe("3 posts")
    expect(pluralizeSwarmUnit(1, "step")).toBe("1 step")
    expect(pluralizeSwarmUnit(0, "step")).toBe("0 steps")
    expect(formatAttentionKind("error")).toBe("Error")
    expect(formatAttentionKind("quota")).toBe("Quota")
    expect(formatAttentionKind("custom_alert")).toBe("Custom_alert")
    expect(formatAttentionKind("")).toBe("Alert")
  })

  test("deriveSwarmEdges builds hierarchy and directed mention handoffs", () => {
    const swarm: ThreadSwarmSnapshot = {
      id: "swarm-edges",
      title: "Edges",
      provider: "antigravity",
      members: [
        member({ name: "coordinator", role: "coordinator", status: "waiting" }),
        member({ name: "backend", status: "working" }),
        member({ name: "ui", status: "waiting" }),
        member({ name: "old", status: "killed" }),
      ],
      messages: [
        message({ seq: 1, agent: "coordinator", text: "@backend start", mentions: ["backend"] }),
        message({ seq: 2, agent: "backend", text: "@ui contract ready", mentions: ["ui"] }),
        message({ seq: 3, agent: "backend", text: "@ui updated field", mentions: ["ui"] }),
        message({ seq: 4, agent: "ui", text: "Sync note", all: true }),
      ],
    }

    const visible = new Set(["coordinator", "backend", "ui"])
    const edges = deriveSwarmEdges(swarm, visible)
    expect(edges.some((e) => e.kind === "hierarchy" && e.from === "coordinator" && e.to === "backend" && e.recent)).toBe(true)
    expect(edges.some((e) => e.kind === "hierarchy" && e.from === "coordinator" && e.to === "ui" && !e.recent)).toBe(true)
    expect(edges.some((e) => e.to === "old" || e.from === "old")).toBe(false)

    const handoff = edges.find((e) => e.kind === "handoff" && e.from === "backend" && e.to === "ui")
    expect(handoff?.weight).toBe(2)
    expect(handoff?.lastSeq).toBe(3)
    expect(handoff?.recent).toBe(true)
  })

  test("computeConstellationLayout arranges 2 workers in a triangle and keeps 3+ centered", () => {
    const members = [
      member({ name: "coordinator", role: "coordinator", status: "waiting" }),
      member({ name: "backend", status: "working" }),
      member({ name: "ui", status: "waiting" }),
      member({ name: "legacy", status: "killed" }),
    ]
    const hidden = computeConstellationLayout(members, 360, 180, { padX: 60, padY: 30 })
    expect(hidden.nodes.map((n) => n.member.name)).toEqual(["coordinator", "backend", "ui"])
    const hub = hidden.nodes.find((n) => n.isHub)!
    const backend = hidden.nodes.find((n) => n.member.name === "backend")!
    const ui = hidden.nodes.find((n) => n.member.name === "ui")!
    expect(hub.x).toBe(180)
    expect(hub.y).toBeLessThan(90)
    expect(backend.x).toBeLessThan(hub.x)
    expect(ui.x).toBeGreaterThan(hub.x)
    expect(backend.y).toBeGreaterThan(hub.y)
    expect(ui.y).toBeGreaterThan(hub.y)
    for (const node of hidden.nodes) {
      expect(node.x).toBeGreaterThanOrEqual(60 - 0.01)
      expect(node.x).toBeLessThanOrEqual(300 + 0.01)
      expect(node.y).toBeGreaterThanOrEqual(30 - 0.01)
      expect(node.y).toBeLessThanOrEqual(150 + 0.01)
    }

    const shown = computeConstellationLayout(members, 360, 180, { showKilled: true, padX: 60, padY: 30 })
    expect(shown.nodes).toHaveLength(4)
    const shownHub = shown.nodes.find((n) => n.isHub)!
    expect(shownHub.x).toBe(180)
    expect(shownHub.y).toBe(90)
  })

  test("clipConstellationEdge keeps endpoints strictly outside both node pills", () => {
    const pillWidth = 104
    const pillHeight = 30
    const gap = 5
    const halfW = pillWidth / 2 + gap
    const halfH = pillHeight / 2 + gap
    const from = { x: 100, y: 120, isHub: false }
    const to = { x: 260, y: 120, isHub: false }
    const clipped = clipConstellationEdge(from, to, {
      cx: 180,
      cy: 80,
      pillWidth,
      pillHeight,
      gap,
      betweenWorkers: true,
    })
    expect(Math.abs(clipped.start.x - from.x) >= halfW - 0.1 || Math.abs(clipped.start.y - from.y) >= halfH - 0.1).toBe(true)
    expect(Math.abs(clipped.end.x - to.x) >= halfW - 0.1 || Math.abs(clipped.end.y - to.y) >= halfH - 0.1).toBe(true)
    expect(clipped.start.x).toBeLessThan(clipped.end.x)
    expect(clipped.ctrl.y).toBeGreaterThan(from.y)

    const diag = clipConstellationEdge(
      { x: 200, y: 50, isHub: true },
      { x: 100, y: 140, isHub: false },
      { cx: 200, cy: 95, pillWidth: 142, pillHeight: 40, gap: 6 },
    )
    expect(Math.abs(diag.start.x - 200) >= 76.9 || Math.abs(diag.start.y - 50) >= 25.9).toBe(true)
    expect(Math.abs(diag.end.x - 100) >= 76.9 || Math.abs(diag.end.y - 140) >= 25.9).toBe(true)

    const asym = clipConstellationEdge(
      { x: 80, y: 100, isHub: false },
      { x: 260, y: 100, isHub: false },
      { cx: 170, cy: 60, pillWidth: 116, fromWidth: 60, toWidth: 112, pillHeight: 34, gap: 5, betweenWorkers: true },
    )
    expect(Math.abs(asym.start.x - 80)).toBeCloseTo(35, 1)
    expect(Math.abs(asym.end.y - 100)).toBeCloseTo(22, 1)
  })

  test("deriveWorkstreamProgress and formatSwarmSteerPrompt handle all states", () => {
    const members = [member({ name: "backend", status: "working" })]
    expect(deriveWorkstreamProgress({ state: "Done", owners: [] }, members).tone).toBe("done")
    expect(deriveWorkstreamProgress({ state: "Done", owners: [] }, members).ratio).toBe(1)
    expect(deriveWorkstreamProgress({ state: "Blocked", owners: [] }, members).tone).toBe("blocked")
    expect(deriveWorkstreamProgress({ state: "In review", owners: [] }, members).ratio).toBe(0.8)
    expect(deriveWorkstreamProgress({ state: "Queued", owners: ["backend"] }, members).tone).toBe("active")
    expect(deriveWorkstreamProgress({ state: "Planned", owners: [] }, members).tone).toBe("idle")

    expect(formatSwarmSteerPrompt(null, "  Check retries  ")).toBe("Check retries")
    expect(formatSwarmSteerPrompt("coordinator", "Pause ui")).toBe("Pause ui")
    expect(formatSwarmSteerPrompt("backend", "Focus on replay window")).toBe("Regarding @backend in the active swarm: Focus on replay window")
    expect(formatSwarmSteerPrompt("backend", "Ask @backend to rerun")).toBe("Ask @backend to rerun")
    expect(formatSwarmSteerPrompt("backend", "   ")).toBe("")
  })
})
