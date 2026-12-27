import { describe, expect, test } from 'bun:test'
import {
  beginSignInChip,
  claimSignInChipLine,
  failSignInChip,
  finishSignInChipLine,
  markSignInChipDelivered,
  releaseSignInChipLine,
  signInChipPhase,
  succeedSignInChip,
} from './signInChipSpoken.ts'

const at = (threadId: string, machineId?: string) => ({ machineId, threadId, callId: 'call-1' })

describe('sign-in chip spoken results', () => {
  test('one press claims busy across panes, then done speaks once', () => {
    const identity = at('thread-a')
    const attempt = beginSignInChip(identity, 'Claude', 'GitHub')
    expect(attempt).not.toBeNull()
    expect(beginSignInChip(identity, 'Claude', 'GitHub')).toBeNull()
    expect(signInChipPhase(identity)).toBe('busy')

    const paneA = Symbol('a')
    const paneB = Symbol('b')
    const busy = claimSignInChipLine(paneA, identity)
    expect(busy?.text).toBe('Asking Claude to sign in to GitHub.')
    expect(claimSignInChipLine(paneB, identity)).toBeNull()
    expect(markSignInChipDelivered(paneA, busy!.id)).toBe(true)
    finishSignInChipLine(paneA, busy!.id)

    expect(succeedSignInChip(identity, attempt!, 'Claude', 'GitHub')).toBe(true)
    expect(signInChipPhase(identity)).toBe('done')
    expect(beginSignInChip(identity, 'Claude', 'GitHub')).toBeNull()
    const done = claimSignInChipLine(paneB, identity)
    expect(done?.text).toBe('Asked Claude to sign in to GitHub.')
    expect(claimSignInChipLine(paneA, identity)).toBeNull()
    expect(markSignInChipDelivered(paneB, done!.id)).toBe(true)
    releaseSignInChipLine(paneB, done!.id)
    expect(claimSignInChipLine(paneA, identity)).toBeNull()
  })

  test('owner leaving before delivery hands the line to the remaining pane', () => {
    const identity = at('thread-b')
    const attempt = beginSignInChip(identity, 'Codex', 'GitLab')!
    const paneA = Symbol('a')
    const paneB = Symbol('b')
    const busy = claimSignInChipLine(paneA, identity)!
    releaseSignInChipLine(paneA, busy.id)
    expect(claimSignInChipLine(paneB, identity)?.id).toBe(busy.id)
    expect(markSignInChipDelivered(paneB, busy.id)).toBe(true)
    finishSignInChipLine(paneB, busy.id)
    expect(succeedSignInChip(identity, attempt, 'Codex', 'GitLab')).toBe(true)
    expect(claimSignInChipLine(paneA, identity)?.text).toBe('Asked Codex to sign in to GitLab.')
  })

  test('failure cancels the busy line and a repeat press speaks it again', () => {
    const identity = at('thread-c')
    const first = beginSignInChip(identity, 'Claude', 'GitHub')!
    const pane = Symbol('pane')
    const busy = claimSignInChipLine(pane, identity)!
    expect(failSignInChip(identity, first)).toBe(true)
    expect(signInChipPhase(identity)).toBe('idle')
    expect(markSignInChipDelivered(pane, busy.id)).toBe(false)
    expect(claimSignInChipLine(pane, identity)).toBeNull()

    const second = beginSignInChip(identity, 'Claude', 'GitHub')!
    expect(second).not.toBe(first)
    expect(claimSignInChipLine(pane, identity)?.text).toBe('Asking Claude to sign in to GitHub.')
    expect(failSignInChip(identity, first)).toBe(false)
    expect(signInChipPhase(identity)).toBe('busy')
  })

  test('identical thread and call ids on different machines stay independent', () => {
    const local = at('thread-d')
    const remote = at('thread-d', 'machine-2')
    const localAttempt = beginSignInChip(local, 'Claude', 'GitHub')!
    const remoteAttempt = beginSignInChip(remote, 'Codex', 'GitHub')!
    expect(signInChipPhase(local)).toBe('busy')
    expect(signInChipPhase(remote)).toBe('busy')
    expect(failSignInChip(local, localAttempt)).toBe(true)
    expect(signInChipPhase(local)).toBe('idle')
    expect(signInChipPhase(remote)).toBe('busy')
    expect(succeedSignInChip(remote, remoteAttempt, 'Codex', 'GitHub')).toBe(true)
    expect(signInChipPhase(remote)).toBe('done')
  })
})
