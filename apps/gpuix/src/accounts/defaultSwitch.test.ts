import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import type { AccountSummary, ProviderSettings, Settings } from '../../../../packages/koko-client/src/types.ts'
import type { UnifiedView } from './store.ts'
import * as realState from '../state.ts'

let activeClient: { call: (method: string, params: unknown) => Promise<unknown> } | null = null
mock.module('../state.ts', () => ({ ...realState, getClient: () => activeClient, localClient: () => activeClient }))

const { getData } = await import('../composer/store.ts')
const { toast } = await import('../shell/toasts.tsx')
const { applyLocalDefaults, refreshAccounts, withDefaultAccounts } = await import('../usage/accounts.ts')
const { makeDefault } = await import('./actions.ts')
const { unifyAccounts } = await import('./unified.ts')
const { machine, summary } = await import('./unified.test.ts')

const makeSettings = (providers: Partial<Settings['providers']>): Settings => ({
  providers: providers as Settings['providers'],
} as Settings)

const agyAccounts = (): AccountSummary[] => [
  summary('antigravity', 'default', { name: 'CLI account', is_default: true }),
  summary('antigravity', 'sbj', { name: 'SBJ', is_default: false }),
]

afterEach(() => {
  activeClient = null
  toast.dismiss()
})

afterAll(() => {
  mock.module('../state.ts', () => realState)
})

describe('withDefaultAccounts', () => {
  test('projects Antigravity default_account to named account and back to default', () => {
    const initial = agyAccounts()
    const toNamed = withDefaultAccounts(initial, { antigravity: { env: {}, default_account: 'sbj' } as ProviderSettings })
    expect(toNamed.map((a) => [a.provider.instance, a.is_default])).toEqual([
      ['default', false],
      ['sbj', true],
    ])
    const backNull = withDefaultAccounts(toNamed, { antigravity: { env: {}, default_account: null } as ProviderSettings })
    expect(backNull.map((a) => [a.provider.instance, a.is_default])).toEqual([
      ['default', true],
      ['sbj', false],
    ])
    const backOmitted = withDefaultAccounts(toNamed, { antigravity: { env: {} } as ProviderSettings })
    expect(backOmitted.map((a) => [a.provider.instance, a.is_default])).toEqual([
      ['default', true],
      ['sbj', false],
    ])
  })

  test('returns the original array reference when no default changed', () => {
    const initial = agyAccounts()
    const unchanged = withDefaultAccounts(initial, { antigravity: { env: {} } as ProviderSettings })
    expect(unchanged).toBe(initial)
    expect(withDefaultAccounts(initial, undefined)).toBe(initial)
  })

  test('defaults missing providers to default and keeps ACP instances false', () => {
    const mixed: AccountSummary[] = [
      summary('antigravity', 'default', { is_default: false }),
      summary('antigravity', 'sbj', { is_default: true }),
      summary('acp', 'custom-agent', { is_default: true }),
      summary('codex', 'work', { is_default: true }),
    ]
    const next = withDefaultAccounts(mixed, { codex: { env: {}, default_account: 'work' } as ProviderSettings })
    expect(next.map((a) => [`${a.provider.kind}:${a.provider.instance}`, a.is_default])).toEqual([
      ['antigravity:default', true],
      ['antigravity:sbj', false],
      ['acp:custom-agent', false],
      ['codex:work', true],
    ])
  })
})

describe('makeDefault for keyless accounts', () => {
  test('switches Antigravity between Terminal login and named account without probing', async () => {
    let settings = makeSettings({ antigravity: { env: {}, accounts: {} } as unknown as ProviderSettings })
    const calls: { method: string; params: unknown }[] = []
    const client = {
      call: async (method: string, params: unknown) => {
        calls.push({ method, params })
        if (method === 'settings.get') return settings
        if (method === 'settings.update') {
          settings = (params as { settings: Settings }).settings
          return settings
        }
        throw new Error(`Unexpected RPC: ${method}`)
      },
    }
    const connect = () => client as never

    const machines = [machine('local', 'Workstation', agyAccounts(), { isLocal: true, features: ['accounts.shared.v1'] })]
    const view = { machines, groups: unifyAccounts(machines), supportsShared: true, primaryId: 'local' } as unknown as UnifiedView
    const sbj = view.groups[0]!.accounts.find((a) => a.name === 'SBJ')!
    const terminal = view.groups[0]!.accounts.find((a) => a.terminalOnly)!

    expect(await makeDefault(view, sbj, connect)).toBe(true)
    expect(settings.providers.antigravity?.default_account).toBe('sbj')
    expect(calls.map((c) => c.method)).toEqual(['settings.get', 'settings.update'])

    calls.length = 0
    expect(await makeDefault(view, terminal, connect)).toBe(true)
    expect(settings.providers.antigravity?.default_account).toBeNull()
    expect(calls.map((c) => c.method)).toEqual(['settings.get', 'settings.update'])
  })

  test('skips offline machines and updates online machines without probing', async () => {
    const calls: { machineId: string; method: string }[] = []
    const connect = (machineId: string) => ({
      call: async (method: string, params: unknown) => {
        calls.push({ machineId, method })
        if (method === 'settings.get') return makeSettings({ antigravity: { env: {} } as ProviderSettings })
        if (method === 'settings.update') return (params as { settings: Settings }).settings
        throw new Error(`Unexpected RPC: ${method}`)
      },
    }) as never

    const machines = [
      machine('mac', 'MacBook', [summary('antigravity', 'sbj', { name: 'SBJ', is_default: false })], { isLocal: true }),
      machine('vps', 'VPS', [summary('antigravity', 'sbj2', { name: 'SBJ', is_default: false })], { online: false, state: 'unreachable' }),
    ]
    const account = unifyAccounts(machines)[0]!.accounts[0]!
    const view = { machines, groups: unifyAccounts(machines), supportsShared: false, primaryId: 'mac' } as unknown as UnifiedView

    expect(await makeDefault(view, account, connect)).toBe(true)
    expect(calls).toEqual([
      { machineId: 'mac', method: 'settings.get' },
      { machineId: 'mac', method: 'settings.update' },
    ])
  })
})

describe('applyLocalDefaults stale-read protection', () => {
  test('keeps a newly applied default when an earlier in-flight account read resolves', async () => {
    let resolveStale!: (value: { accounts: AccountSummary[]; unfollowed_defaults: [] }) => void
    let readCount = 0
    activeClient = {
      call: (method: string) => {
        if (method !== 'providers.accounts.list') throw new Error(`Unexpected RPC: ${method}`)
        readCount++
        if (readCount === 1) return Promise.resolve({ accounts: agyAccounts(), unfollowed_defaults: [] })
        if (readCount === 2) return new Promise((resolve) => { resolveStale = resolve })
        return Promise.resolve({ accounts: [], unfollowed_defaults: [] })
      },
    }

    try {
      expect(await refreshAccounts()).toBe(true)
      expect(getData().accounts.map((a) => [a.provider.instance, a.is_default])).toEqual([
        ['default', true],
        ['sbj', false],
      ])

      const pendingRead = refreshAccounts()
      applyLocalDefaults({ providers: { antigravity: { env: {}, default_account: 'sbj' } as ProviderSettings } })
      expect(getData().accounts.map((a) => [a.provider.instance, a.is_default])).toEqual([
        ['default', false],
        ['sbj', true],
      ])

      resolveStale({ accounts: agyAccounts(), unfollowed_defaults: [] })
      expect(await pendingRead).toBe(true)
      expect(getData().accounts.map((a) => [a.provider.instance, a.is_default])).toEqual([
        ['default', false],
        ['sbj', true],
      ])
    } finally {
      await refreshAccounts()
    }
  })
})
