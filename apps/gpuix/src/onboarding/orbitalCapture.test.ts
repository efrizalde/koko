import { describe, expect, test } from 'bun:test'
import type { Agent } from './agentsStore.ts'
import {
  computeAgentCardPosition,
  computeAgentsCorePoint,
  computeAgentsStageRect,
  computeOrbitalGeometry,
  computeOrbitalPlacements,
} from './OrbitalCapture.tsx'

function makeAgent(kind: Agent['kind'], state: Agent['state']): Pick<Agent, 'kind' | 'state'> {
  return { kind, state }
}

describe('OrbitalCapture geometry and placement', () => {
  test('crowns the default ready agent at 12 o’clock periapsis on the inner ring', () => {
    const geom = computeOrbitalGeometry(720, 560)
    const agents = [
      makeAgent('claude-code', 'ready'),
      makeAgent('codex', 'ready'),
      makeAgent('opencode', 'ready'),
      makeAgent('cursor', 'signin'),
      makeAgent('antigravity', 'missing'),
    ]

    const placed = computeOrbitalPlacements(agents, 'codex', geom)
    const codex = placed.find((p) => p.kind === 'codex')!
    expect(codex.ring).toBe('inner')
    expect(codex.isDefault).toBe(true)
    expect(Math.round(codex.x)).toBe(Math.round(geom.cx))
    expect(Math.round(codex.y)).toBe(Math.round(geom.cy - geom.innerRy))

    // Other ready agents sit on the inner ring, not at periapsis.
    const claude = placed.find((p) => p.kind === 'claude-code')!
    const opencode = placed.find((p) => p.kind === 'opencode')!
    expect(claude.ring).toBe('inner')
    expect(claude.isDefault).toBe(false)
    expect(opencode.ring).toBe('inner')
    expect(opencode.isDefault).toBe(false)

    // Non-ready agents drift on the outer ring.
    const cursor = placed.find((p) => p.kind === 'cursor')!
    const agy = placed.find((p) => p.kind === 'antigravity')!
    expect(cursor.ring).toBe('outer')
    expect(agy.ring).toBe('outer')
  })

  test('when no agents are ready, all agents sit on the outer ring and none holds default', () => {
    const geom = computeOrbitalGeometry(680, 520)
    const agents = [
      makeAgent('claude-code', 'signin'),
      makeAgent('codex', 'missing'),
    ]
    const placed = computeOrbitalPlacements(agents, null, geom)
    expect(placed.every((p) => p.ring === 'outer')).toBe(true)
    expect(placed.some((p) => p.isDefault)).toBe(false)
  })

  test('computeAgentsStageRect and computeAgentsCorePoint fill the full viewport edge-to-edge', () => {
    const desk = computeAgentsStageRect(1440, 900)
    expect(desk.stacked).toBe(false)
    expect(desk.x).toBe(0)
    expect(desk.y).toBe(52)
    expect(desk.width).toBe(1440)
    expect(desk.height).toBe(778)

    const core = computeAgentsCorePoint(1440, 900)
    expect(core.x).toBe(720)
    expect(core.y).toBe(52 + Math.round(778 * 0.49))
    expect(core.innerRx).toBe(248)
    expect(core.innerRy).toBe(182)

    const narrow = computeAgentsStageRect(960, 820)
    expect(narrow.stacked).toBe(false)
    expect(narrow.width).toBe(960)
  })

  test('computeAgentCardPosition anchors beside top, left, and right capsules inside bounds', () => {
    const geo = computeOrbitalGeometry(1440, 778)
    const agents = [
      makeAgent('claude-code', 'ready'),
      makeAgent('codex', 'signin'),
      makeAgent('cursor', 'missing'),
    ]
    const placed = computeOrbitalPlacements(agents, 'claude-code', geo)
    const claude = placed.find((p) => p.kind === 'claude-code')!
    const codex = placed.find((p) => p.kind === 'codex')!
    const cursor = placed.find((p) => p.kind === 'cursor')!

    const claudePos = computeAgentCardPosition(claude, geo)
    expect(claudePos.side).toBe('right')
    expect(claudePos.x).toBeGreaterThan(claude.x)

    const codexPos = computeAgentCardPosition(codex, geo)
    expect(codexPos.side).toBe('left')
    expect(codexPos.x + 280).toBeLessThan(codex.x)
    expect(codexPos.x).toBeGreaterThanOrEqual(16)

    const cursorPos = computeAgentCardPosition(cursor, geo)
    expect(cursorPos.side).toBe('right')
    expect(cursorPos.x + 280).toBeLessThanOrEqual(geo.width - 16)
  })
})
