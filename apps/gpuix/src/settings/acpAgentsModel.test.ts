// More agents: each added agent's row offers the one fix that gets it working, and the agents you can add put popular ones first.
import { describe, expect, test } from 'bun:test'
import type { AcpAgentSummary, AcpRegistryAgent } from '../../../../packages/koko-client/src/types.ts'
import { agentStatus, registryOrder } from './acpAgentsModel.ts'

const agent = (patch: Partial<AcpAgentSummary> = {}, source: 'registry' | 'override' | 'local' = 'registry'): AcpAgentSummary =>
  ({ instance: 'i', name: 'Gemini CLI', agent: { source, registry_id: 'gemini', version: '0.71.1', program: '/bin/gemini' }, permission_modes: [], ...patch }) as AcpAgentSummary
const keyOnly = { protocol_version: 1, load_session: true, list_sessions: false, fork: false, images: false, mcp_http: false, auth_methods: [{ id: 'key', name: 'API key', kind: 'env_var', env: [{ name: 'GEMINI_API_KEY' }] }] } as AcpAgentSummary['capabilities']

describe('agentStatus', () => {
  test('a missing program: install again from the registry, fix your own command', () => {
    const missing = { kind: 'tool_missing', title: 'x' } as AcpAgentSummary['problem']
    expect(agentStatus(agent({ problem: missing })).fix).toBe('reinstall')
    expect(agentStatus(agent({ problem: missing }, 'local')).fix).toBe('edit_command')
  })
  test('needs a key only when it asks for one, none is saved, and it offers no other sign-in', () => {
    expect(agentStatus(agent({ capabilities: keyOnly }))).toMatchObject({ line: 'Needs an API key', fix: 'add_key' })
    const saved = agent({ capabilities: keyOnly, agent: { source: 'registry', version: '1', program: 'p', env: { GEMINI_API_KEY: 'koko-secret:x' } } as AcpAgentSummary['agent'] })
    expect(agentStatus(saved).fix).toBeNull()
    const browser = { ...keyOnly!, auth_methods: [...keyOnly!.auth_methods!, { id: 'web', name: 'Sign in', kind: 'agent' as const }] }
    expect(agentStatus(agent({ capabilities: browser })).fix).toBeNull()
  })
  test('an update says both versions and offers Update', () => {
    expect(agentStatus(agent({ latest_version: '0.72.0' }))).toMatchObject({ line: 'Version 0.71.1 · 0.72.0 is available', fix: 'update' })
  })
})

test('registryOrder: popular first, then by name; a search matches the description', () => {
  const entry = (id: string, name: string, description = '') => ({ id, name, version: '1', description }) as AcpRegistryAgent
  const list = [entry('zed-agent', 'Zeta'), entry('alpha', 'Alpha'), entry('goose', 'goose'), entry('gemini', 'Gemini CLI', 'Google’s CLI')]
  expect(registryOrder(list).map((a) => a.id)).toEqual(['gemini', 'goose', 'alpha', 'zed-agent'])
  expect(registryOrder(list, 'google').map((a) => a.id)).toEqual(['gemini'])
})
