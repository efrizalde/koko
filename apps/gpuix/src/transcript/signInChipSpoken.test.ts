import { describe, expect, test } from 'bun:test'
import {
  beginSignInChip,
  claimSignInChipLine,
  failSignInChip,
  finishSignInChipLine,
  markSignInChipDelivered,
  mountSignInChip,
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

  test('identical thread and call ids mounted on different machines stay independent', () => {
    const local = at('thread-d')
    const remote = at('thread-d', 'machine-2')
    const unmountLocal = mountSignInChip(Symbol('local'), local)
    const unmountRemote = mountSignInChip(Symbol('remote'), remote)
    const localAttempt = beginSignInChip(local, 'Claude', 'GitHub')!
    const remoteAttempt = beginSignInChip(remote, 'Codex', 'GitHub')!
    expect(remoteAttempt).not.toBe(localAttempt)
    expect(signInChipPhase(local)).toBe('busy')
    expect(signInChipPhase(remote)).toBe('busy')
    expect(failSignInChip(local, localAttempt)).toBe(true)
    expect(signInChipPhase(local)).toBe('idle')
    expect(signInChipPhase(remote)).toBe('busy')
    expect(succeedSignInChip(remote, remoteAttempt, 'Codex', 'GitHub')).toBe(true)
    expect(signInChipPhase(remote)).toBe('done')
    unmountLocal()
    unmountRemote()
  })

  test('a thread move after settling away speaks done once and refuses a repeat press', () => {
    const before = at('thread-e', 'machine-1')
    const after = at('thread-e', 'machine-2')
    const paneA = Symbol('a')
    const unmountA = mountSignInChip(paneA, before)
    const attempt = beginSignInChip(before, 'Claude', 'GitHub')!
    const busy = claimSignInChipLine(paneA, before)!
    expect(markSignInChipDelivered(paneA, busy.id)).toBe(true)
    finishSignInChipLine(paneA, busy.id)
    unmountA()
    expect(succeedSignInChip(before, attempt, 'Claude', 'GitHub')).toBe(true)

    const paneB = Symbol('b')
    const unmountB = mountSignInChip(paneB, after)
    expect(signInChipPhase(after)).toBe('done')
    expect(beginSignInChip(after, 'Claude', 'GitHub')).toBeNull()
    const done = claimSignInChipLine(paneB, after)!
    expect(done.text).toBe('Asked Claude to sign in to GitHub.')
    expect(markSignInChipDelivered(paneB, done.id)).toBe(true)
    finishSignInChipLine(paneB, done.id)
    expect(claimSignInChipLine(paneB, after)).toBeNull()
    unmountB()
  })

  test('a thread move while busy migrates the queued line and the old settle lands', () => {
    const before = at('thread-f', 'machine-1')
    const after = at('thread-f', 'machine-2')
    const unmountA = mountSignInChip(Symbol('a'), before)
    const attempt = beginSignInChip(before, 'Codex', 'GitLab')!
    unmountA()

    const paneB = Symbol('b')
    const unmountB = mountSignInChip(paneB, after)
    expect(signInChipPhase(after)).toBe('busy')
    expect(beginSignInChip(after, 'Codex', 'GitLab')).toBeNull()
    const busy = claimSignInChipLine(paneB, after)!
    expect(busy.text).toBe('Asking Codex to sign in to GitLab.')
    expect(markSignInChipDelivered(paneB, busy.id)).toBe(true)
    finishSignInChipLine(paneB, busy.id)
    expect(succeedSignInChip(before, attempt, 'Codex', 'GitLab')).toBe(true)
    expect(signInChipPhase(after)).toBe('done')
    expect(claimSignInChipLine(paneB, after)?.text).toBe('Asked Codex to sign in to GitLab.')
    unmountB()
  })

  test('a new machine chip beside the old one inherits busy when the old chip leaves', () => {
    const before = at('thread-g', 'machine-1')
    const after = at('thread-g', 'machine-2')
    const unmountA = mountSignInChip(Symbol('a'), before)
    const attempt = beginSignInChip(before, 'Claude', 'GitHub')!
    const paneB = Symbol('b')
    const unmountB = mountSignInChip(paneB, after)
    expect(signInChipPhase(after)).toBe('idle')
    expect(claimSignInChipLine(paneB, after)).toBeNull()

    unmountA()
    const busy = claimSignInChipLine(paneB, after)!
    expect(busy.text).toBe('Asking Claude to sign in to GitHub.')
    expect(signInChipPhase(after)).toBe('busy')
    expect(beginSignInChip(after, 'Claude', 'GitHub')).toBeNull()
    expect(markSignInChipDelivered(paneB, busy.id)).toBe(true)
    finishSignInChipLine(paneB, busy.id)
    expect(succeedSignInChip(before, attempt, 'Claude', 'GitHub')).toBe(true)
    expect(claimSignInChipLine(paneB, after)?.text).toBe('Asked Claude to sign in to GitHub.')
    unmountB()
  })

  test('a new machine chip beside the old one inherits done when the old chip leaves', () => {
    const before = at('thread-h', 'machine-1')
    const after = at('thread-h', 'machine-2')
    const paneA = Symbol('a')
    const unmountA = mountSignInChip(paneA, before)
    const attempt = beginSignInChip(before, 'Codex', 'GitLab')!
    const busy = claimSignInChipLine(paneA, before)!
    expect(markSignInChipDelivered(paneA, busy.id)).toBe(true)
    finishSignInChipLine(paneA, busy.id)
    const paneB = Symbol('b')
    const unmountB = mountSignInChip(paneB, after)
    expect(succeedSignInChip(before, attempt, 'Codex', 'GitLab')).toBe(true)
    expect(signInChipPhase(after)).toBe('idle')
    expect(claimSignInChipLine(paneB, after)).toBeNull()

    unmountA()
    const done = claimSignInChipLine(paneB, after)!
    expect(done.text).toBe('Asked Codex to sign in to GitLab.')
    expect(signInChipPhase(after)).toBe('done')
    expect(beginSignInChip(after, 'Codex', 'GitLab')).toBeNull()
    expect(markSignInChipDelivered(paneB, done.id)).toBe(true)
    finishSignInChipLine(paneB, done.id)
    expect(claimSignInChipLine(paneB, after)).toBeNull()
    unmountB()
  })
})
