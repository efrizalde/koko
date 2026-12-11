import { describe, expect, test } from 'bun:test'
import { terminalHereState } from './terminalHere.ts'

describe('Open terminal here', () => {
  test('a worktree thread on a reachable machine opens in the worktree', () => {
    expect(terminalHereState({ worktreePath: '/worktrees/repo/abc', live: true })).toEqual({ enabled: true, cwd: '/worktrees/repo/abc' })
  })

  test('a group worktree thread opens in its worktree container', () => {
    expect(terminalHereState({ worktreePath: '/worktrees/group/abc', live: true, machineName: 'fedora' })).toEqual({ enabled: true, cwd: '/worktrees/group/abc' })
  })

  test('a thread without a worktree is disabled and says why', () => {
    expect(terminalHereState({ worktreePath: null, live: true })).toEqual({ enabled: false, reason: 'This thread has no worktree' })
  })

  test('a worktree thread whose machine is away is disabled and names the machine', () => {
    expect(terminalHereState({ worktreePath: '/worktrees/repo/abc', live: false, machineName: 'fedora' })).toEqual({ enabled: false, reason: 'fedora is offline' })
    expect(terminalHereState({ worktreePath: '/worktrees/repo/abc', live: false })).toEqual({ enabled: false, reason: 'This machine is offline' })
  })

  test('no worktree wins over an offline machine: the worktree is the missing piece either way', () => {
    expect(terminalHereState({ worktreePath: null, live: false, machineName: 'fedora' })).toEqual({ enabled: false, reason: 'This thread has no worktree' })
  })

  test('while the thread loads the action is disabled without a guessed reason', () => {
    expect(terminalHereState({ worktreePath: undefined, live: true })).toEqual({ enabled: false })
  })

  test('an empty worktree folder names no folder to open in', () => {
    expect(terminalHereState({ worktreePath: '', live: true })).toEqual({ enabled: false, reason: 'This thread has no worktree' })
  })
})
