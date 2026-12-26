import { expect, test } from 'bun:test'
import { agentPanelSpoken } from './agentPanelSpoken.ts'

test('agent panel actions speak by name while busy and stay silent settled', () => {
  expect(agentPanelSpoken(null)).toBe('')
  expect(agentPanelSpoken({ kind: 'key', agent: 'Gemini' })).toBe('Saving Gemini’s key.')
  expect(agentPanelSpoken({ kind: 'variable', name: 'API_KEY', removing: false })).toBe('Saving API_KEY.')
  expect(agentPanelSpoken({ kind: 'variable', name: 'API_KEY', removing: true })).toBe('Removing API_KEY.')
  expect(agentPanelSpoken({ kind: 'command', agent: 'Gemini' })).toBe('Saving Gemini’s command.')
  expect(agentPanelSpoken({ kind: 'terminal', agent: 'Gemini' })).toBe('Opening the sign-in terminal for Gemini.')
  expect(agentPanelSpoken({ kind: 'local', name: 'My agent' })).toBe('Adding My agent.')
})
