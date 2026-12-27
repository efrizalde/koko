import { beforeEach, describe, expect, test } from 'bun:test'
import {
  claimHeldMessageSpoken,
  deliverHeldMessageSpoken,
  heldMessageBusyAction,
  heldMessageError,
  heldMessageHead,
  heldMessageKey,
  heldMessageScope,
  offerHeldMessageAsk,
  offerHeldMessageBusy,
  offerHeldMessageDone,
  offerHeldMessageError,
  releaseHeldMessageSpoken,
  resetHeldMessageSpoken,
} from './heldMessageSpoken.ts'

const scope = heldMessageScope(undefined, 'thread-1')
const key = heldMessageKey(undefined, 'thread-1', 'msg-1')

beforeEach(() => resetHeldMessageSpoken())

describe('held message spoken results', () => {
  test('a live arrival speaks once across panes, claimant leaving hands it over', async () => {
    expect(offerHeldMessageAsk(key, 'Helper wants to send a task. Task. Dismiss or Deliver.')).toBe(true)
    expect(offerHeldMessageAsk(key, 'Helper wants to send a task. Task. Dismiss or Deliver.')).toBe(false)
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('pending')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('other')
    releaseHeldMessageSpoken(scope, 'pane-a')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('pending')
    const head = heldMessageHead(scope)!
    expect(deliverHeldMessageSpoken(scope, head.seq, 'pane-b')).toBe(true)
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('delivered')
    await Bun.sleep(650)
    expect(heldMessageHead(scope)).toBeNull()
  })

  test('one press claims the decision, failure queues behind busy, retry supersedes it', async () => {
    expect(offerHeldMessageBusy(key, 'deliver', 'Delivering message.')).toBe(true)
    expect(offerHeldMessageBusy(key, 'dismiss', 'Dismissing message.')).toBe(false)
    expect(heldMessageBusyAction(key)).toBe('deliver')
    offerHeldMessageError(key, 'Unable to deliver the message.')
    expect(heldMessageBusyAction(key)).toBeNull()
    expect(heldMessageError(key)).toBe('Unable to deliver the message.')
    expect(heldMessageHead(scope)?.text).toBe('Delivering message.')
    // Retry before either line delivers: the stale failure never speaks.
    expect(offerHeldMessageBusy(key, 'dismiss', 'Dismissing message.')).toBe(true)
    expect(heldMessageError(key)).toBe('')
    expect(heldMessageHead(scope)?.text).toBe('Dismissing message.')
    offerHeldMessageDone(key, 'Message dismissed.')
    expect(offerHeldMessageBusy(key, 'deliver', 'Delivering message.')).toBe(false)
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('pending')
    deliverHeldMessageSpoken(scope, heldMessageHead(scope)!.seq, 'pane-a')
    await Bun.sleep(650)
    expect(heldMessageHead(scope)?.text).toBe('Message dismissed.')
  })

  test('lines speak in offer order across messages in one thread', async () => {
    const other = heldMessageKey(undefined, 'thread-1', 'msg-2')
    offerHeldMessageAsk(key, 'First. Dismiss or Deliver.')
    offerHeldMessageAsk(other, 'Second. Dismiss or Deliver.')
    expect(heldMessageHead(scope)?.text).toBe('First. Dismiss or Deliver.')
    claimHeldMessageSpoken(scope, 'pane-a')
    deliverHeldMessageSpoken(scope, heldMessageHead(scope)!.seq, 'pane-a')
    await Bun.sleep(650)
    expect(heldMessageHead(scope)?.text).toBe('Second. Dismiss or Deliver.')
  })

  test('identical ids on different machines stay independent', () => {
    const localScope = heldMessageScope('desk', 'thread-1')
    const localKey = heldMessageKey('desk', 'thread-1', 'msg-1')
    const remoteScope = heldMessageScope('machine-2', 'thread-1')
    const remoteKey = heldMessageKey('machine-2', 'thread-1', 'msg-1')
    offerHeldMessageBusy(localKey, 'deliver', 'Delivering message.')
    expect(offerHeldMessageBusy(remoteKey, 'dismiss', 'Dismissing message.')).toBe(true)
    expect(heldMessageHead(localScope)?.text).toBe('Delivering message.')
    expect(heldMessageHead(remoteScope)?.text).toBe('Dismissing message.')
    expect(claimHeldMessageSpoken(localScope, 'pane-a')).toBe('pending')
    expect(claimHeldMessageSpoken(remoteScope, 'pane-b')).toBe('pending')
  })
})
