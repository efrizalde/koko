import { beforeEach, describe, expect, test } from 'bun:test'
import {
  claimHeldMessageSpoken,
  deliverHeldMessageSpoken,
  heldMessageBusyAction,
  heldMessageError,
  heldMessageHead,
  heldMessageKey,
  heldMessageScope,
  joinHeldMessageSpoken,
  leaveHeldMessageSpoken,
  offerHeldMessageAsk,
  offerHeldMessageBusy,
  offerHeldMessageDone,
  offerHeldMessageError,
  resetHeldMessageSpoken,
} from './heldMessageSpoken.ts'

const scope = heldMessageScope(undefined, 'thread-1')
const key = heldMessageKey(undefined, 'thread-1', 'msg-1')

beforeEach(() => resetHeldMessageSpoken())

describe('held message spoken results', () => {
  test('a live arrival speaks once across panes, claimant leaving hands it over', async () => {
    expect(offerHeldMessageAsk(key, 'Helper wants to send a task. Task. Dismiss or Deliver.')).toBe(true)
    expect(offerHeldMessageAsk(key, 'Helper wants to send a task. Task. Dismiss or Deliver.')).toBe(false)
    joinHeldMessageSpoken(scope, 'pane-a')
    joinHeldMessageSpoken(scope, 'pane-b')
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('pending')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('other')
    leaveHeldMessageSpoken(scope, 'pane-a')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('pending')
    const head = heldMessageHead(scope)!
    expect(deliverHeldMessageSpoken(scope, head.seq, 'pane-b')).toBe(true)
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('delivered')
    await Bun.sleep(650)
    expect(heldMessageHead(scope)).toBeNull()
  })

  test('a delivered line transfers when its pane leaves during the hold', async () => {
    joinHeldMessageSpoken(scope, 'pane-a')
    joinHeldMessageSpoken(scope, 'pane-b')
    offerHeldMessageBusy(key, 'deliver', 'Delivering message.')
    offerHeldMessageDone(key, 'Message delivered.')
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('pending')
    expect(deliverHeldMessageSpoken(scope, heldMessageHead(scope)!.seq, 'pane-a')).toBe(true)
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('delivered')
    // The owner leaves mid hold. The busy line goes to the remaining
    // pane instead of clearing unheard, and the result stays behind it.
    await Bun.sleep(400)
    leaveHeldMessageSpoken(scope, 'pane-a')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('pending')
    expect(heldMessageHead(scope)?.text).toBe('Delivering message.')
    expect(deliverHeldMessageSpoken(scope, heldMessageHead(scope)!.seq, 'pane-b')).toBe(true)
    // Past the first hold, inside the fresh one: the old timer must not
    // clear the line early in its new pane.
    await Bun.sleep(300)
    expect(heldMessageHead(scope)?.text).toBe('Delivering message.')
    await Bun.sleep(400)
    expect(heldMessageHead(scope)?.text).toBe('Message delivered.')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('pending')
    expect(deliverHeldMessageSpoken(scope, heldMessageHead(scope)!.seq, 'pane-b')).toBe(true)
    joinHeldMessageSpoken(scope, 'pane-a')
    leaveHeldMessageSpoken(scope, 'pane-b')
    expect(claimHeldMessageSpoken(scope, 'pane-a')).toBe('pending')
    expect(heldMessageHead(scope)?.text).toBe('Message delivered.')
  })

  test('a delivered line does not repeat when no pane remains', async () => {
    joinHeldMessageSpoken(scope, 'pane-a')
    offerHeldMessageAsk(key, 'Helper wants to send a task. Task. Dismiss or Deliver.')
    claimHeldMessageSpoken(scope, 'pane-a')
    deliverHeldMessageSpoken(scope, heldMessageHead(scope)!.seq, 'pane-a')
    leaveHeldMessageSpoken(scope, 'pane-a')
    // Switching away and back inside the hold stays silent.
    joinHeldMessageSpoken(scope, 'pane-b')
    expect(claimHeldMessageSpoken(scope, 'pane-b')).toBe('delivered')
    await Bun.sleep(650)
    expect(heldMessageHead(scope)).toBeNull()

    // Both panes leave after a handover, before the remaining pane
    // claims: the line holds and clears instead of replaying on return.
    const otherScope = heldMessageScope(undefined, 'thread-2')
    const otherKey = heldMessageKey(undefined, 'thread-2', 'msg-1')
    joinHeldMessageSpoken(otherScope, 'pane-a')
    joinHeldMessageSpoken(otherScope, 'pane-b')
    offerHeldMessageAsk(otherKey, 'Helper wants to send a task. Task. Dismiss or Deliver.')
    claimHeldMessageSpoken(otherScope, 'pane-a')
    deliverHeldMessageSpoken(otherScope, heldMessageHead(otherScope)!.seq, 'pane-a')
    leaveHeldMessageSpoken(otherScope, 'pane-a')
    leaveHeldMessageSpoken(otherScope, 'pane-b')
    joinHeldMessageSpoken(otherScope, 'pane-c')
    expect(claimHeldMessageSpoken(otherScope, 'pane-c')).toBe('delivered')
    await Bun.sleep(650)
    expect(heldMessageHead(otherScope)).toBeNull()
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
