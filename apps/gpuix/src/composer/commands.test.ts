import { describe, expect, test } from 'bun:test'
import { LOCAL_COMMAND_NAMES, threadCommandSpecs } from '@/lib/threadCommands'

const names = (specs: ReturnType<typeof threadCommandSpecs>) => specs.map(spec => spec.name)
const native = [{ name: 'review', description: 'Review a diff' }, { name: 'stop', description: 'Harness stop' }, { name: 'fork', description: 'Harness fork' }, { name: 'compact', description: 'Compact' }]

describe('thread slash commands (shared with the desktop)', () => {
  test('a project thread lists the desktop order', () => {
    expect(names(threadCommandSpecs({ freeChat: false, canCompact: true, providerKind: 'codex', nativeCommands: [] }))).toEqual(
      ['resume', 'sessions', 'compact', 'new', 'fork', 'reconnect', 'stop', 'activity', 'agents', 'attach', 'terminal', 'changes', 'files', 'environment', 'pr', 'archive', 'settings', 'usage'])
  })
  test('a free chat has no project panels and its own new-thread hint', () => {
    const specs = threadCommandSpecs({ freeChat: true, canCompact: false, providerKind: 'codex', nativeCommands: [] })
    expect(names(specs)).toEqual(['resume', 'sessions', 'new', 'fork', 'reconnect', 'stop', 'activity', 'agents', 'attach', 'terminal', 'archive', 'settings', 'usage'])
    expect(specs.find(spec => spec.name === 'new')?.hint).toBe('Start a new free chat')
  })
  test('harness commands come after compact, use their short name for collisions, and never repeat compact', () => {
    const specs = threadCommandSpecs({ freeChat: false, canCompact: true, providerKind: 'claude-code', nativeCommands: native })
    expect(names(specs).slice(0, 7)).toEqual(['resume', 'sessions', 'compact', 'review', 'claude:stop', 'claude:fork', 'new'])
    expect(specs.find(spec => spec.name === 'fork')).toMatchObject({ kind: 'local', hint: 'Fork from the last reply' })
    expect(specs.find(spec => spec.name === 'claude:fork')).toMatchObject({ kind: 'native', invocation: 'fork' })
    expect(specs.find(spec => spec.name === 'claude:stop')).toMatchObject({ kind: 'native', invocation: 'stop', label: 'Stop', hint: 'Claude Code · Harness stop' })
    expect(specs.find(spec => spec.name === 'review')?.hint).toBe('Claude Code · Review a diff')
  })
  test('/btw comes after new only on a daemon with side questions, and reserves the harness name', () => {
    const withAside = threadCommandSpecs({ freeChat: false, canCompact: false, canAside: true, providerKind: 'claude-code', nativeCommands: [{ name: 'btw', description: 'Side question' }] })
    expect(names(withAside).slice(2, 5)).toEqual(['claude:btw', 'new', 'btw'])
    expect(withAside.find(spec => spec.name === 'btw')).toMatchObject({ kind: 'local', hint: 'Ask a side question; the agent keeps working' })
    expect(names(threadCommandSpecs({ freeChat: false, canCompact: false, providerKind: 'codex', nativeCommands: [] }))).not.toContain('btw')
  })
  test('every local command is reserved against harness names', () => {
    const specs = threadCommandSpecs({ freeChat: false, canCompact: true, providerKind: 'codex', nativeCommands: [] })
    for (const spec of specs) if (spec.kind === 'local' && spec.name !== 'compact' && spec.name !== 'reconnect' && spec.name !== 'agents') expect(LOCAL_COMMAND_NAMES as readonly string[]).toContain(spec.name)
  })
})
