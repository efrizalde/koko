import { expect, test } from 'bun:test'
import type { PalChannel } from '../../../../../packages/koko-client/src/types.ts'
import { AUDIENCES, GROUP_REPLIES, GUEST_ACCESS, GUEST_NOTE, ID_HINTS, missingTokens, NO_SERVER_NOTE, parseIds, PROVIDERS, sameIds, SETUP_STEPS, statusChip, statusLine } from './model.ts'

function channel(patch: Partial<PalChannel> = {}): PalChannel {
  return {
    id: 'c1',
    pal_id: 'p1',
    provider: 'telegram',
    label: 'Mira on Telegram',
    enabled: true,
    status: 'connected',
    owner_user_ids: ['111'],
    guest_reply_limit: 5,
    secrets: { bot_token: 'set' },
    created_at: '2026-12-19T00:00:00Z',
    updated_at: '2026-12-19T00:00:00Z',
    ...patch,
  }
}

test('the status line says what is going on in plain words', () => {
  expect(statusLine(channel({ bot_name: '@mira_bot' }))).toBe('Connected to Telegram as @mira_bot.')
  expect(statusLine(channel({ status: 'error', status_reason: 'Telegram refused the bot token.' }))).toBe('Telegram refused the bot token.')
  expect(statusLine(channel({ status: 'connecting' }))).toBe('Connecting to Telegram…')
  expect(statusLine(channel({ enabled: false, secrets: { bot_token: 'missing' } }))).toBe('Paste the bot token to connect.')
  expect(statusLine(channel({ enabled: false, owner_user_ids: [] }))).toBe('Add your own user id, then turn it on.')
  expect(statusLine(channel({ enabled: false }))).toBe('Turned off.')
  expect(statusLine(channel({ provider: 'slack', enabled: false, secrets: { bot_token: 'missing', app_token: 'missing' } })))
    .toBe('Paste the bot token and app-level token to connect.')
})

test('the chip follows the switch first, then the connection', () => {
  expect(statusChip(channel({ enabled: false, status: 'connected' }))).toEqual({ label: 'Off', tone: 'neutral' })
  expect(statusChip(channel())).toEqual({ label: 'Connected', tone: 'success' })
  expect(statusChip(channel({ status: 'error' })).tone).toBe('danger')
  expect(statusChip(channel({ status: 'stopped' })).label).toBe('Stopped')
})

test('Slack needs both tokens', () => {
  expect(missingTokens(channel({ provider: 'slack', secrets: { bot_token: 'set', app_token: 'missing' } }))).toEqual(['app-level token'])
  expect(missingTokens(channel({ provider: 'discord', secrets: { bot_token: 'set' } }))).toEqual([])
})

test('ids split at commas, spaces and lines, once each', () => {
  expect(parseIds(' 111, 222\n333  111 ,,')).toEqual(['111', '222', '333'])
  expect(parseIds('')).toEqual([])
  expect(sameIds(['1', '2'], parseIds('1,2'))).toBe(true)
  expect(sameIds(undefined, [])).toBe(true)
})

test('copy has no em dash or double hyphen and every platform has steps', () => {
  const copy = [
    ...PROVIDERS.flatMap((provider) => [...SETUP_STEPS[provider], ID_HINTS[provider].user, ID_HINTS[provider].chat]),
    ...[...AUDIENCES, ...GROUP_REPLIES, ...GUEST_ACCESS].flatMap((option) => [option.title, option.description]),
    NO_SERVER_NOTE,
    GUEST_NOTE,
  ]
  for (const text of copy) {
    expect(text.includes('\u2014')).toBe(false)
    expect(text.includes('--')).toBe(false)
  }
  for (const provider of PROVIDERS) expect(SETUP_STEPS[provider].length).toBeGreaterThan(3)
  expect(SETUP_STEPS.telegram.join(' ')).toContain('Do not set a webhook')
  expect(SETUP_STEPS.discord.join(' ')).toContain('Message Content Intent')
  expect(SETUP_STEPS.slack.join(' ')).toContain('Socket Mode')
})
