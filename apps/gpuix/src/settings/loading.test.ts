import { describe, expect, test } from 'bun:test'
import type { ConnectionStatus } from '../../../../packages/koko-client/src/client.ts'
import { isConnectionPending } from './resource.ts'
import type { SettingsTabId } from './sections.ts'
import { settingsContentState, tabRequiresSettings } from './skeletons.tsx'

const ALL_TABS: SettingsTabId[] = [
  'general',
  'appearance',
  'notifications',
  'keyboard',
  'memory',
  'agents',
  'accounts',
  'integrations',
  'tools',
  'skills',
  'plugins',
  'projects',
  'computer',
  'browser',
  'machines',
  'devices',
  'remote',
  'background',
  'storage',
  'about',
]

describe('settings loading helpers', () => {
  test('only tabs backed by settings.get wait for the settings document', () => {
    const required = ALL_TABS.filter(tabRequiresSettings)
    const independent = ALL_TABS.filter((tab) => !tabRequiresSettings(tab))
    expect(required).toEqual(['general', 'notifications', 'agents', 'projects', 'computer', 'browser', 'background'])
    expect(independent).toEqual([
      'appearance',
      'keyboard',
      'memory',
      'accounts',
      'integrations',
      'tools',
      'skills',
      'plugins',
      'machines',
      'devices',
      'remote',
      'storage',
      'about',
    ])
  })

  test('settingsContentState unblocks independent tabs and keeps loading, error, and offline distinct', () => {
    expect(
      settingsContentState({
        tab: 'about',
        hasSettings: false,
        hasReadError: true,
        connectionStatus: 'failed',
      }),
    ).toBe('content')

    expect(
      settingsContentState({
        tab: 'memory',
        hasSettings: false,
        hasReadError: false,
        connectionStatus: 'closed',
      }),
    ).toBe('content')

    expect(
      settingsContentState({
        tab: 'general',
        hasSettings: true,
        hasReadError: false,
        connectionStatus: 'failed',
      }),
    ).toBe('content')

    expect(
      settingsContentState({
        tab: 'general',
        hasSettings: false,
        hasReadError: true,
        connectionStatus: 'open',
      }),
    ).toBe('error')

    expect(
      settingsContentState({
        tab: 'general',
        hasSettings: false,
        hasReadError: false,
        connectionStatus: 'failed',
      }),
    ).toBe('offline')

    expect(
      settingsContentState({
        tab: 'general',
        hasSettings: false,
        hasReadError: false,
        connectionStatus: 'closed',
      }),
    ).toBe('offline')

    expect(
      settingsContentState({
        tab: 'general',
        hasSettings: false,
        hasReadError: false,
        connectionStatus: 'connecting',
      }),
    ).toBe('loading')
  })

  test('isConnectionPending matches active and retrying connection states only', () => {
    const cases: [ConnectionStatus, boolean][] = [
      ['idle', true],
      ['connecting', true],
      ['open', true],
      ['reconnecting', true],
      ['failed', false],
      ['closed', false],
    ]
    for (const [status, expected] of cases) {
      expect(isConnectionPending(status), status).toBe(expected)
    }
  })
})
