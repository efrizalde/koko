import { expect, test } from 'bun:test'
import { toolsActionSpoken } from './toolsActionSpoken.ts'

test('tools actions speak by name while busy and name the landed state', () => {
  expect(toolsActionSpoken(null)).toBe('')
  expect(toolsActionSpoken({ kind: 'gateway', enabled: true, done: false })).toBe('Turning the MCP gateway on.')
  expect(toolsActionSpoken({ kind: 'gateway', enabled: false, done: true })).toBe('The MCP gateway is off.')
  expect(toolsActionSpoken({ kind: 'server', name: 'github', enabled: false, done: false })).toBe('Turning github off.')
  expect(toolsActionSpoken({ kind: 'server', name: 'github', enabled: true, done: true })).toBe('github is on.')
  expect(toolsActionSpoken({ kind: 'check', name: 'github' })).toBe('Starting github.')
  expect(toolsActionSpoken({ kind: 'check', name: 'github', statusLine: 'Running, 3 tools.' })).toBe('github: Running, 3 tools.')
  expect(toolsActionSpoken({ kind: 'check', name: 'github', statusLine: 'It didn’t start' })).toBe('github: It didn’t start.')
})
