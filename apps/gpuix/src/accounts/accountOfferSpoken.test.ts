import { afterEach, describe, expect, test } from 'bun:test'
import {
  accountOfferKey,
  accountOfferSpokenDelay,
  accountOfferSpokenLine,
  answerAccountOfferSpoken,
  deliverAccountOfferSpoken,
  resetAccountOfferSpoken,
} from './accountOfferSpoken.ts'

afterEach(resetAccountOfferSpoken)

describe('account offer spoken line', () => {
  test('speaks the title, body, shown accounts, and choices', () => {
    expect(accountOfferSpokenLine({
      title: 'Use your accounts on fedora?',
      accounts: ['Work', 'Personal', 'Team'],
      moreAccounts: 2,
      choices: ['Never', 'Not now', 'Set up'],
    })).toBe('Use your accounts on fedora? Accounts: Work, Personal, Team, and 2 more. Choices: Never, Not now, Set up.')
    expect(accountOfferSpokenLine({
      title: 'Share MacBook’s sign-ins?',
      body: 'Your other machines use them without signing in again.',
      accounts: [],
      moreAccounts: 0,
      choices: ['Never', 'Not now', 'Share sign-ins'],
    })).toBe('Share MacBook’s sign-ins? Your other machines use them without signing in again. Choices: Never, Not now, Share sign-ins.')
    expect(accountOfferSpokenLine({
      title: 'fedora’s default was Personal, now Work everywhere',
      accounts: [],
      moreAccounts: 0,
      choices: ['Change', 'Keep'],
    })).toBe('fedora’s default was Personal, now Work everywhere. Choices: Change, Keep.')
  })

  test('keys by offer and situation', () => {
    expect(accountOfferKey({ id: 'new_machine:fedora', fingerprint: 'a' }))
      .not.toBe(accountOfferKey({ id: 'new_machine:fedora', fingerprint: 'b' }))
  })
})

describe('account offer spoken delivery', () => {
  test('a delivered line stays silent, updated words speak after the hold', () => {
    const key = 'offer-a'
    expect(accountOfferSpokenDelay(key, 'First.', 1_000)).toBe(50)
    deliverAccountOfferSpoken(key, 'First.', 1_050)
    expect(accountOfferSpokenDelay(key, 'First.', 1_100)).toBeNull()
    expect(accountOfferSpokenDelay(key, 'Updated.', 1_100)).toBe(550)
    expect(accountOfferSpokenDelay(key, 'Updated.', 1_650)).toBe(50)
  })

  test('the next offer cannot clear a filled line before the hold', () => {
    deliverAccountOfferSpoken('offer-a', 'First.', 1_000)
    expect(accountOfferSpokenDelay('offer-b', 'Second.', 1_250)).toBe(350)
    expect(accountOfferSpokenDelay('offer-b', 'Second.', 1_600)).toBe(50)
  })

  test('answering before delivery silences that situation only', () => {
    answerAccountOfferSpoken('offer-a')
    expect(accountOfferSpokenDelay('offer-a', 'First.', 1_000)).toBeNull()
    expect(accountOfferSpokenDelay('offer-b', 'Second.', 1_000)).toBe(50)
  })
})
