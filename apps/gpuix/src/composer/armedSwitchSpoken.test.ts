import { describe, expect, test } from 'bun:test'
import {
  ARMED_SWITCH_CANCEL_ERROR,
  ARMED_SWITCH_CANCELING_LINE,
  ARMED_SWITCH_PREVIOUS_CANCELING_LINE,
  armedSwitchIdentity,
  armedSwitchScope,
  armedSwitchSpoken,
  beginArmedSwitchCancel,
  claimArmedSwitchExecuting,
  failArmedSwitchCancel,
  getArmedSwitchState,
  mountArmedSwitch,
  succeedArmedSwitchCancel,
  unmountArmedSwitch,
} from './armedSwitchSpoken.ts'

const thread = {
  provider: { kind: 'codex' as const, instance: 'codex-main' },
  model: 'gpt-5',
  effort: 'high',
}
const target = {
  provider: { kind: 'claude-code' as const, instance: 'claude-main' },
  model: 'opus',
  effort: 'medium',
}
const identity = armedSwitchIdentity(thread, target, 'arm-1')

function spoken(scope: string, instance: string, id = identity, executing = false): string {
  return armedSwitchSpoken(getArmedSwitchState(scope), instance, id, executing)
}

describe('armedSwitchSpoken', () => {
  test('identity pins machine scope, current pick, next pick, and arm', () => {
    expect(armedSwitchScope('machine-a', 'thread-1')).not.toBe(armedSwitchScope('machine-b', 'thread-1'))
    expect(armedSwitchScope(undefined, 'thread-1')).not.toBe(armedSwitchScope('machine-a', 'thread-1'))
    expect(armedSwitchIdentity(thread, target, 'arm-2')).not.toBe(identity)
    expect(armedSwitchIdentity({ ...thread, model: 'gpt-5-mini' }, target, 'arm-1')).not.toBe(identity)
    expect(armedSwitchIdentity(thread, { ...target, effort: 'low' }, 'arm-1')).not.toBe(identity)
    expect(armedSwitchIdentity(thread, { ...target, provider: { kind: 'claude-code', instance: 'claude-work' } }, 'arm-1')).not.toBe(identity)
  })

  test('idle is silent, only the pressing pane speaks busy, and overlap is blocked synchronously', () => {
    const scope = armedSwitchScope('machine-a', 'thread-idle')
    mountArmedSwitch(scope, 'pane-a', identity)
    mountArmedSwitch(scope, 'pane-b', identity)
    expect(spoken(scope, 'pane-a')).toBe('')
    const attempt = beginArmedSwitchCancel(scope, 'pane-a', identity)
    expect(attempt).not.toBeNull()
    expect(beginArmedSwitchCancel(scope, 'pane-b', identity)).toBeNull()
    expect(spoken(scope, 'pane-a')).toBe(ARMED_SWITCH_CANCELING_LINE)
    expect(spoken(scope, 'pane-b')).toBe('')
    succeedArmedSwitchCancel(scope, attempt!)
    expect(spoken(scope, 'pane-a')).toBe('')
    expect(getArmedSwitchState(scope).phase).toBe('idle')
  })

  test('failure speaks word for word and a repeat press re-announces it', () => {
    const scope = armedSwitchScope('machine-a', 'thread-repeat')
    mountArmedSwitch(scope, 'pane-a', identity)
    const first = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    failArmedSwitchCancel(scope, first)
    expect(spoken(scope, 'pane-a')).toBe(ARMED_SWITCH_CANCEL_ERROR)
    const second = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    expect(second).toBeGreaterThan(first)
    expect(spoken(scope, 'pane-a')).toBe(ARMED_SWITCH_CANCELING_LINE)
    failArmedSwitchCancel(scope, second)
    expect(spoken(scope, 'pane-a')).toBe(ARMED_SWITCH_CANCEL_ERROR)
  })

  test('failure settling while away is claimed on return, and a new pick supersedes it', () => {
    const scope = armedSwitchScope('machine-a', 'thread-return')
    mountArmedSwitch(scope, 'pane-a', identity)
    const attempt = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    unmountArmedSwitch(scope, 'pane-a')
    failArmedSwitchCancel(scope, attempt)
    expect(getArmedSwitchState(scope).speaker).toBeNull()
    mountArmedSwitch(scope, 'pane-return', identity)
    expect(spoken(scope, 'pane-return')).toBe(ARMED_SWITCH_CANCEL_ERROR)
    unmountArmedSwitch(scope, 'pane-return')
    const nextIdentity = armedSwitchIdentity(thread, { ...target, model: 'sonnet' }, 'arm-2')
    mountArmedSwitch(scope, 'pane-new', nextIdentity)
    expect(getArmedSwitchState(scope).phase).toBe('idle')
    expect(spoken(scope, 'pane-new', nextIdentity)).toBe('')
  })

  test('failure transfers to a remaining pane only when the pressing pane left before it settled', () => {
    const scope = armedSwitchScope('machine-a', 'thread-transfer')
    mountArmedSwitch(scope, 'pane-a', identity)
    mountArmedSwitch(scope, 'pane-b', identity)
    const attempt = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    unmountArmedSwitch(scope, 'pane-a')
    failArmedSwitchCancel(scope, attempt)
    expect(spoken(scope, 'pane-b')).toBe(ARMED_SWITCH_CANCEL_ERROR)
    unmountArmedSwitch(scope, 'pane-b')
    mountArmedSwitch(scope, 'pane-c', identity)
    expect(spoken(scope, 'pane-c')).toBe('')
  })

  test('stale completion cannot clear or fail a newer cancel', () => {
    const scope = armedSwitchScope('machine-a', 'thread-stale')
    mountArmedSwitch(scope, 'pane-a', identity)
    const first = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    succeedArmedSwitchCancel(scope, first)
    const second = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    failArmedSwitchCancel(scope, first)
    succeedArmedSwitchCancel(scope, first)
    expect(getArmedSwitchState(scope).phase).toBe('canceling')
    expect(spoken(scope, 'pane-a')).toBe(ARMED_SWITCH_CANCELING_LINE)
    failArmedSwitchCancel(scope, second)
    expect(spoken(scope, 'pane-a')).toBe(ARMED_SWITCH_CANCEL_ERROR)
  })

  test('pick change during cancel supersedes the failure, so a later identical pick starts idle and silent', () => {
    const scope = armedSwitchScope('machine-a', 'thread-pick-change')
    // No arm id, so the later identical pick carries the same identity.
    const pickA = armedSwitchIdentity(thread, target, null)
    const pickB = armedSwitchIdentity(thread, { ...target, model: 'sonnet' }, null)
    mountArmedSwitch(scope, 'pane-a', pickA)
    const attempt = beginArmedSwitchCancel(scope, 'pane-a', pickA)!
    // Pick B while the cancel runs. The row remounts under B, its
    // Cancel stays disabled, and one pane speaks why.
    unmountArmedSwitch(scope, 'pane-a')
    mountArmedSwitch(scope, 'pane-a', pickB)
    mountArmedSwitch(scope, 'pane-b', pickB)
    expect(getArmedSwitchState(scope).phase).toBe('canceling')
    expect(spoken(scope, 'pane-a', pickB)).toBe(ARMED_SWITCH_PREVIOUS_CANCELING_LINE)
    expect(spoken(scope, 'pane-b', pickB)).toBe('')
    expect(beginArmedSwitchCancel(scope, 'pane-a', pickB)).toBeNull()
    failArmedSwitchCancel(scope, attempt)
    expect(getArmedSwitchState(scope).phase).toBe('idle')
    expect(spoken(scope, 'pane-a', pickB)).toBe('')
    // Pick A again. The new row is idle and silent, and its Cancel works.
    unmountArmedSwitch(scope, 'pane-a')
    unmountArmedSwitch(scope, 'pane-b')
    mountArmedSwitch(scope, 'pane-a', pickA)
    expect(getArmedSwitchState(scope).phase).toBe('idle')
    expect(spoken(scope, 'pane-a', pickA)).toBe('')
    expect(beginArmedSwitchCancel(scope, 'pane-a', pickA)).not.toBeNull()
    expect(spoken(scope, 'pane-a', pickA)).toBe(ARMED_SWITCH_CANCELING_LINE)
  })

  test('pick back to the same pick before the superseded failure settles stays busy, then idle and silent', () => {
    const scope = armedSwitchScope('machine-a', 'thread-pick-back')
    const pickA = armedSwitchIdentity(thread, target, null)
    const pickB = armedSwitchIdentity(thread, { ...target, model: 'sonnet' }, null)
    mountArmedSwitch(scope, 'pane-a', pickA)
    const attempt = beginArmedSwitchCancel(scope, 'pane-a', pickA)!
    unmountArmedSwitch(scope, 'pane-a')
    mountArmedSwitch(scope, 'pane-a', pickB)
    expect(spoken(scope, 'pane-a', pickB)).toBe(ARMED_SWITCH_PREVIOUS_CANCELING_LINE)
    unmountArmedSwitch(scope, 'pane-a')
    mountArmedSwitch(scope, 'pane-a', pickA)
    expect(getArmedSwitchState(scope).phase).toBe('canceling')
    expect(spoken(scope, 'pane-a', pickA)).toBe(ARMED_SWITCH_CANCELING_LINE)
    failArmedSwitchCancel(scope, attempt)
    expect(getArmedSwitchState(scope).phase).toBe('idle')
    expect(spoken(scope, 'pane-a', pickA)).toBe('')
  })

  test('executing clears the cancel announcer and one pane claims the switching line per send', () => {
    const scope = armedSwitchScope('machine-a', 'thread-executing')
    mountArmedSwitch(scope, 'pane-a', identity)
    mountArmedSwitch(scope, 'pane-b', identity)
    const attempt = beginArmedSwitchCancel(scope, 'pane-a', identity)!
    expect(spoken(scope, 'pane-a', identity, true)).toBe('')
    expect(claimArmedSwitchExecuting(scope, 'pane-a', 'send-1')).toBe(true)
    expect(claimArmedSwitchExecuting(scope, 'pane-b', 'send-1')).toBe(false)
    unmountArmedSwitch(scope, 'pane-a')
    expect(claimArmedSwitchExecuting(scope, 'pane-b', 'send-1')).toBe(false)
    mountArmedSwitch(scope, 'pane-return', identity)
    expect(claimArmedSwitchExecuting(scope, 'pane-return', 'send-1')).toBe(false)
    expect(claimArmedSwitchExecuting(scope, 'pane-b', 'send-2')).toBe(true)
    expect(claimArmedSwitchExecuting(scope, 'pane-b', null)).toBe(false)
    failArmedSwitchCancel(scope, attempt)
    expect(spoken(scope, 'pane-b')).toBe(ARMED_SWITCH_CANCEL_ERROR)
  })
})
