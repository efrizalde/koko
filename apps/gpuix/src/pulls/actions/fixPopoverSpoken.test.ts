import { describe, expect, test } from 'bun:test'
import { beginFixPopoverSend, claimFixPopoverErrorSpeaker, claimFixPopoverSend, failFixPopoverSend, fixPopoverSendIdentity, fixPopoverSpoken, getFixPopoverSend, mountFixPopoverSend, settleFixPopoverSend, unmountFixPopoverSend } from './fixPopoverSpoken.ts'

describe('fixPopoverSpoken', () => {
  test('idle stays silent and blocked speaks the visible line', () => {
    expect(fixPopoverSpoken({ sending: null, error: null, blocked: false })).toBe('')
    expect(fixPopoverSpoken({ sending: null, error: null, blocked: true })).toBe('That conversation is busy. Choose another or wait for it to finish.')
  })

  test('sending is pinned and failure wins word for word', () => {
    expect(fixPopoverSpoken({ sending: 'Sending the build failure to a new conversation.', error: null, blocked: true })).toBe('Sending the build failure to a new conversation.')
    expect(fixPopoverSpoken({ sending: 'Sending the build failure to a new conversation.', error: 'Could not send the failure', blocked: false })).toBe('Could not send the failure.')
  })
})

describe('fix popover send store', () => {
  test('switch away and back during a send stays busy, blocks a duplicate, and claims success once', () => {
    const identity = 'project:run:job-away-back'
    mountFixPopoverSend(identity, 'first')
    expect(beginFixPopoverSend(identity, 'first', 'Sending the build failure to a new conversation.', 'new')).toBe(true)
    unmountFixPopoverSend(identity, 'first')
    expect(getFixPopoverSend(identity).busy).toBe(true)
    mountFixPopoverSend(identity, 'second')
    expect(getFixPopoverSend(identity).busy).toBe(true)
    expect(beginFixPopoverSend(identity, 'second', 'Sending again.', 'new')).toBe(false)
    settleFixPopoverSend(identity, 'thread-1')
    expect(claimFixPopoverSend(identity, 'first')).toBeNull()
    expect(claimFixPopoverSend(identity, 'second')).toBe('thread-1')
    expect(claimFixPopoverSend(identity, 'second')).toBeNull()
    expect(getFixPopoverSend(identity).busy).toBe(false)
    unmountFixPopoverSend(identity, 'second')
  })

  test('success settling while away claims no navigation on return', () => {
    const identity = 'project:run:job-success-away'
    mountFixPopoverSend(identity, 'first')
    expect(beginFixPopoverSend(identity, 'first', 'Sending.', 'new')).toBe(true)
    unmountFixPopoverSend(identity, 'first')
    settleFixPopoverSend(identity, 'thread-2')
    mountFixPopoverSend(identity, 'second')
    expect(getFixPopoverSend(identity).busy).toBe(false)
    expect(getFixPopoverSend(identity).completedThreadId).toBeNull()
    expect(claimFixPopoverSend(identity, 'second')).toBeNull()
    unmountFixPopoverSend(identity, 'second')
  })

  test('failure settling while away is kept for return and spoken by the returning popover', () => {
    const identity = 'project:run:job-failure-away'
    mountFixPopoverSend(identity, 'first')
    expect(beginFixPopoverSend(identity, 'first', 'Sending.', 'thread-3')).toBe(true)
    unmountFixPopoverSend(identity, 'first')
    failFixPopoverSend(identity, 'Could not send the failure.')
    expect(getFixPopoverSend(identity).error).toBe('Could not send the failure.')
    expect(getFixPopoverSend(identity).errorSpeaker).toBeNull()
    mountFixPopoverSend(identity, 'second')
    expect(getFixPopoverSend(identity).choice).toBe('thread-3')
    claimFixPopoverErrorSpeaker(identity, 'second')
    expect(getFixPopoverSend(identity).errorSpeaker).toBe('second')
    unmountFixPopoverSend(identity, 'second')
    mountFixPopoverSend(identity, 'third')
    expect(getFixPopoverSend(identity).error).toBeNull()
    unmountFixPopoverSend(identity, 'third')
  })

  test('member repositories with the same run and job ids stay independent', () => {
    const repoA = fixPopoverSendIdentity('project/member-a', 42, 1)
    const repoB = fixPopoverSendIdentity('project/member-b', 42, 1)
    mountFixPopoverSend(repoA, 'repo-a')
    expect(beginFixPopoverSend(repoA, 'repo-a', 'Sending.', 'thread-a')).toBe(true)
    failFixPopoverSend(repoA, 'Could not send the failure.')
    mountFixPopoverSend(repoB, 'repo-b')
    expect(getFixPopoverSend(repoB).busy).toBe(false)
    expect(getFixPopoverSend(repoB).error).toBeNull()
    expect(getFixPopoverSend(repoB).choice).toBeNull()
    expect(getFixPopoverSend(repoB).errorSpeaker).toBeNull()
    expect(beginFixPopoverSend(repoB, 'repo-b', 'Sending.', 'new')).toBe(true)
    settleFixPopoverSend(repoB, 'thread-b')
    expect(claimFixPopoverSend(repoB, 'repo-b')).toBe('thread-b')
    expect(getFixPopoverSend(repoA).error).toBe('Could not send the failure.')
    unmountFixPopoverSend(repoA, 'repo-a')
    unmountFixPopoverSend(repoB, 'repo-b')
  })

  test('failure speaker transfers when its owner unmounts beside another popover', () => {
    const identity = fixPopoverSendIdentity('project/member-a', 43, 1)
    mountFixPopoverSend(identity, 'owner')
    mountFixPopoverSend(identity, 'remaining')
    expect(beginFixPopoverSend(identity, 'owner', 'Sending.', 'new')).toBe(true)
    failFixPopoverSend(identity, 'Could not send the failure.')
    expect(getFixPopoverSend(identity).errorSpeaker).toBe('owner')
    unmountFixPopoverSend(identity, 'owner')
    expect(getFixPopoverSend(identity).errorSpeaker).toBe('remaining')
    mountFixPopoverSend(identity, 'returning')
    claimFixPopoverErrorSpeaker(identity, 'returning')
    expect(getFixPopoverSend(identity).errorSpeaker).toBe('remaining')
    unmountFixPopoverSend(identity, 'remaining')
    expect(getFixPopoverSend(identity).errorSpeaker).toBe('returning')
    unmountFixPopoverSend(identity, 'returning')
  })

  test('success claim transfers when its owner unmounts beside another popover', () => {
    const identity = fixPopoverSendIdentity('project/member-a', 44, 1)
    mountFixPopoverSend(identity, 'owner')
    mountFixPopoverSend(identity, 'remaining')
    expect(beginFixPopoverSend(identity, 'owner', 'Sending.', 'new')).toBe(true)
    settleFixPopoverSend(identity, 'thread-5')
    expect(getFixPopoverSend(identity).applyTo).toBe('owner')
    unmountFixPopoverSend(identity, 'owner')
    expect(getFixPopoverSend(identity).applyTo).toBe('remaining')
    mountFixPopoverSend(identity, 'returning')
    expect(claimFixPopoverSend(identity, 'returning')).toBeNull()
    expect(claimFixPopoverSend(identity, 'remaining')).toBe('thread-5')
    expect(claimFixPopoverSend(identity, 'remaining')).toBeNull()
    unmountFixPopoverSend(identity, 'remaining')
    unmountFixPopoverSend(identity, 'returning')
  })

  test('another job identity is unaffected by a pending send', () => {
    const identity = 'project:run:job-one'
    const other = 'project:other-run:job-two'
    mountFixPopoverSend(identity, 'first')
    mountFixPopoverSend(other, 'second')
    expect(beginFixPopoverSend(identity, 'first', 'Sending.', 'new')).toBe(true)
    expect(getFixPopoverSend(other).busy).toBe(false)
    expect(beginFixPopoverSend(other, 'second', 'Sending.', 'new')).toBe(true)
    failFixPopoverSend(identity, 'Could not send the failure.')
    settleFixPopoverSend(other, 'thread-4')
    expect(claimFixPopoverSend(other, 'second')).toBe('thread-4')
    unmountFixPopoverSend(identity, 'first')
    unmountFixPopoverSend(other, 'second')
  })
})
