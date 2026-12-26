import { describe, expect, test } from 'bun:test'
import { fixPopoverSpoken } from './fixPopoverSpoken.ts'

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
