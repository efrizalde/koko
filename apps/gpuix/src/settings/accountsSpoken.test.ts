import { expect, test } from 'bun:test'
import { accountsSpoken } from './accountsSpoken.ts'

test('accounts speak loading, settled counts, outdated machines, and empty', () => {
  const base = { loading: false, accounts: 0, agentsWithoutAccount: 0, outdated: [] as string[] }
  expect(accountsSpoken({ ...base, loading: true })).toBe('Loading accounts.')
  expect(accountsSpoken({ ...base, accounts: 1 })).toBe('1 account.')
  expect(accountsSpoken({ ...base, accounts: 3, agentsWithoutAccount: 1 }))
    .toBe('3 accounts. 1 agent without an account.')
  expect(accountsSpoken({ ...base, agentsWithoutAccount: 2 })).toBe('2 agents without an account.')
  expect(accountsSpoken({ ...base, outdated: ['Studio Mac · Update Koko'] }))
    .toBe('Studio Mac · Update Koko.')
  expect(accountsSpoken({ ...base, accounts: 2, outdated: ['Studio Mac · Update Koko'] }))
    .toBe('2 accounts.')
  expect(accountsSpoken(base)).toBe('No accounts yet.')
})
