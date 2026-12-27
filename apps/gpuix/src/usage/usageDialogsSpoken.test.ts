import { describe, expect, test } from 'bun:test'
import { pricingSpoken, quotaSpoken, redeemSpoken } from './usageDialogsSpoken.ts'

describe('usageDialogsSpoken', () => {
  test('redeem speaks pinned window then the answer word for word', () => {
    expect(redeemSpoken({ accountName: 'Work', using: null, answer: null })).toBe('')
    expect(redeemSpoken({ accountName: 'Work', using: 'Weekly', answer: null })).toBe('Using a reset credit for Work on the Weekly window.')
    expect(redeemSpoken({ accountName: 'Work', using: 'Weekly', answer: 'Reset applied' })).toBe('Reset applied.')
    expect(redeemSpoken({ accountName: 'Work', using: 'Weekly', answer: 'Could not reset.' })).toBe('Could not reset.')
  })

  test('pricing speaks loading, result, saving, and error first', () => {
    expect(pricingSpoken({ loading: true, busy: false, error: null, result: null })).toBe('Loading model prices.')
    expect(pricingSpoken({ loading: false, busy: false, error: null, result: null })).toBe('')
    expect(pricingSpoken({ loading: false, busy: false, error: null, result: 'Price for model-a added.' })).toBe('Price for model-a added.')
    expect(pricingSpoken({ loading: false, busy: true, error: null, result: 'Price for model-a added.' })).toBe('Saving model prices.')
    expect(pricingSpoken({ loading: false, busy: true, error: 'A price needs a model', result: null })).toBe('A price needs a model.')
  })

  test('quota speaks loading, action, health, result, and error first', () => {
    expect(quotaSpoken({ loading: true, action: null, error: null, result: null, health: null })).toBe('Loading quota sources.')
    expect(quotaSpoken({ loading: false, action: null, error: null, result: null, health: null })).toBe('')
    expect(quotaSpoken({ loading: false, action: { kind: 'saving', name: 'Team' }, error: null, result: null, health: null })).toBe('Saving quota source Team.')
    expect(quotaSpoken({ loading: false, action: { kind: 'removing', name: 'Team' }, error: null, result: null, health: null })).toBe('Removing quota source Team.')
    expect(quotaSpoken({ loading: false, action: null, error: null, result: 'Quota source Team saved.', health: 'Team: Could not read this source.' })).toBe('Quota source Team saved. Team: Could not read this source.')
    expect(quotaSpoken({ loading: false, action: null, error: null, result: 'Quota source Team saved.', health: null })).toBe('Quota source Team saved.')
    expect(quotaSpoken({ loading: false, action: { kind: 'saving', name: 'Team' }, error: 'A quota source needs a name and a URL.', result: null, health: null })).toBe('A quota source needs a name and a URL.')
  })
})
