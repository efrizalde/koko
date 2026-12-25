// The flow store: scene moves are explicit, a late or doubled press moves nothing, and a new environment starts the run over.
import { beforeEach, describe, expect, test } from 'bun:test'
import { flow, go, goFrom, openFlow, reopenFlow, resetFlow } from './flow.ts'

beforeEach(() => { resetFlow(); openFlow() })

describe('goFrom', () => {
  test('moves only from the scene on screen', () => {
    expect(flow.get().scene).toBe('hero')
    expect(goFrom('hero', 'agents')).toBe(true)
    expect(flow.get()).toMatchObject({ scene: 'agents', dir: 1 })
    // The same press again, and a press from a scene that has gone, change nothing: no scene is skipped.
    expect(goFrom('hero', 'agents')).toBe(false)
    expect(goFrom('agents', 'projects')).toBe(true)
    expect(goFrom('agents', 'projects')).toBe(false)
    expect(flow.get().scene).toBe('projects')
    expect(goFrom('projects', 'style')).toBe(true)
    expect(goFrom('style', 'connect')).toBe(true)
    expect(flow.get().scene).toBe('connect')
    expect(flow.get().visited).toMatchObject({ hero: true, agents: true, projects: true, style: true })
  })
  test('Back moves one scene and never past the first', () => {
    goFrom('hero', 'agents')
    expect(goFrom('agents', 'hero')).toBe(true)
    expect(flow.get()).toMatchObject({ scene: 'hero', dir: -1 })
    expect(goFrom('agents', 'hero')).toBe(false)
  })
  test('go jumps across setup steps and updates direction', () => {
    goFrom('hero', 'agents')
    go('style')
    expect(flow.get()).toMatchObject({ scene: 'style', dir: 1 })
    go('agents')
    expect(flow.get()).toMatchObject({ scene: 'agents', dir: -1 })
  })
})

describe('resetFlow', () => {
  test('a new environment starts over: closed, hero, not finished', () => {
    goFrom('hero', 'agents')
    flow.set({ finished: true, open: false })
    resetFlow()
    expect(flow.get()).toMatchObject({ open: false, scene: 'hero', finished: false, releasing: false, handoff: null, visited: {} })
  })

  test('reopenFlow restarts onboarding at hero even after finishing', () => {
    goFrom('hero', 'agents')
    flow.set({ finished: true, open: false, visited: { hero: true, agents: true } })
    reopenFlow()
    expect(flow.get()).toMatchObject({ open: true, scene: 'hero', finished: false, releasing: false, handoff: null, visited: {} })
  })
})
