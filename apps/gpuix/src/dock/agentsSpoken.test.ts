import { describe, expect, test } from 'bun:test'
import { agentsSpoken } from './agentsSpoken.ts'

const none = { ancestors: 0, branches: 0, compare: 0, agents: 0, workflowTasks: 0 }

describe('agentsSpoken', () => {
  test('offline and empty speak the visible copy, loading speaks, failed stays silent beside its alert', () => {
    expect(agentsSpoken('offline', none)).toBe('Machine offline. Reconnect to see related threads.')
    expect(agentsSpoken('loading', none)).toBe('Loading related threads.')
    expect(agentsSpoken('failed', none)).toBe('')
    expect(agentsSpoken('empty', none)).toBe('No related threads yet. Fork this thread or ask the agent to delegate work.')
  })

  test('settled line names each kind present, singular and plural, zero kinds omitted', () => {
    expect(agentsSpoken('ready', { ancestors: 1, branches: 2, compare: 1, agents: 3, workflowTasks: 0 }))
      .toBe('Related threads ready. 1 ancestor, 2 branches, 1 compare thread, 3 agents.')
    expect(agentsSpoken('ready', { ...none, agents: 1 })).toBe('Related threads ready. 1 agent.')
    expect(agentsSpoken('ready', { ...none, workflowTasks: 2 })).toBe('Related threads ready. 2 workflow tasks.')
  })

  test('ready with nothing counted still settles on the empty line', () => {
    expect(agentsSpoken('ready', none)).toBe('No related threads yet. Fork this thread or ask the agent to delegate work.')
  })
})
