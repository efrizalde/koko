import { expect, mock, test } from 'bun:test'
import type { Settings } from '../../../../packages/koko-client/src/types.ts'

// Settings writes are optimistic and queued (the scroll jump on click, #309's batch): the page shows a change at once, a
// second change made while the first saves is not dropped, and a failure goes back to what the daemon last confirmed.
type Doc = { generate_titles: boolean; worktrees_default: boolean; providers: Record<string, never>; disabled_providers?: Settings['disabled_providers'] }
const sent: Doc[] = []
const answers: { resolve: (doc: Doc) => void; reject: (error: unknown) => void }[] = []
let accountSettingsCall: ((method: string, params: unknown) => unknown) | undefined
const client = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string, params: { settings: Doc }) => {
    if (accountSettingsCall) return Promise.resolve(accountSettingsCall(method, params))
    if (method !== 'settings.update') return Promise.resolve({})
    sent.push(params.settings)
    return new Promise<Doc>((resolve, reject) => answers.push({ resolve, reject }))
  },
  onNotification: () => () => {},
}
const real = await import('../state.ts')
mock.module('../state.ts', () => ({ ...real, getClient: () => client, localClient: () => client }))
const toasts: { error: unknown; action: string; id?: string }[] = []
mock.module('../problems/toast.ts', () => ({ toastProblem: (error: unknown, context: { action: string; id?: string }) => { toasts.push({ error, ...context }); return context.id ?? '' } }))
const { latestError, latestReadError, latestSettings, retrySettingsRead, setProviderEnabled, setSettings, updateSettings } = await import('./store.ts')
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const doc = () => latestSettings() as unknown as Doc

test('a change shows at once, and a second one made while the first saves is sent after it', async () => {
  setSettings({ generate_titles: true, worktrees_default: false, providers: {} } as never)
  const first = updateSettings({ generate_titles: false } as never)
  expect(doc()).toEqual({ generate_titles: false, worktrees_default: false, providers: {} })
  const second = updateSettings({ worktrees_default: true } as never)
  expect(doc()).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  await tick()
  expect(sent).toHaveLength(1)
  // The first answer is older than what the page shows: the page keeps its newer document.
  answers[0]!.resolve({ ...sent[0]! })
  await first
  expect(doc()).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  await tick()
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  answers[1]!.resolve({ ...sent[1]! })
  await second
  expect(doc()).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  expect(latestError()).toBeNull()
})

test('a failed save goes back to the confirmed document and reports the failure', async () => {
  sent.length = 0
  answers.length = 0
  toasts.length = 0
  setSettings({ generate_titles: true, worktrees_default: false, providers: {} } as never)
  const write = updateSettings({ generate_titles: false } as never)
  expect(doc().generate_titles).toBe(false)
  await tick()
  answers[0]!.reject(new Error('disk full'))
  await write
  expect(doc()).toEqual({ generate_titles: true, worktrees_default: false, providers: {} })
  expect(latestError()?.action).toBe('save the settings')
  // The store itself says so, so a save from onboarding or a Pal pane is not silent
  // until Settings happens to open.
  expect(toasts).toHaveLength(1)
  expect(toasts[0]?.action).toBe('save the settings')
  expect(toasts[0]?.id).toBe('settings-save')
})

test('a change queued behind a failed save is sent with it, not dropped', async () => {
  sent.length = 0
  answers.length = 0
  toasts.length = 0
  setSettings({ generate_titles: true, worktrees_default: false, providers: {} } as never)
  const first = updateSettings({ generate_titles: false } as never)
  await tick()
  const second = updateSettings({ worktrees_default: true } as never)
  answers[0]!.reject(new Error('disk full'))
  await first
  await tick()
  // The queued write carries both changes; nothing went back yet and no failure was shown.
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  expect(doc()).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  answers[1]!.resolve({ ...sent[1]! })
  await second
  expect(doc()).toEqual({ generate_titles: false, worktrees_default: true, providers: {} })
  expect(latestError()).toBeNull()
  expect(toasts).toHaveLength(0)
})

test('disabling one provider and re-enabling another preserves the other choices', async () => {
  sent.length = 0
  answers.length = 0
  setSettings({ providers: {}, disabled_providers: ['cursor', 'pi'] } as Settings)
  const disable = setProviderEnabled('codex', false)
  await tick()
  expect(sent[0]?.disabled_providers).toEqual(['cursor', 'pi', 'codex'])
  const enable = setProviderEnabled('cursor', true)
  answers[0]!.resolve(sent[0]!)
  await disable
  await tick()
  expect(sent[1]?.disabled_providers).toEqual(['pi', 'codex'])
  answers[1]!.resolve(sent[1]!)
  await enable
})

test('a provider settings change can select an account added after Settings was last open', async () => {
  const { updateProviderSettings } = await import('../usage/accounts.ts')
  type AccountSettings = Pick<Settings, 'providers' | 'generate_titles'>
  const existing = { name: 'Personal', directory: '/accounts/personal' }
  const added = { name: 'Work', directory: '/accounts/work' }
  const cached: AccountSettings = { providers: { 'claude-code': { env: {}, accounts: { personal: existing } } }, generate_titles: false }
  let daemon: AccountSettings = {
    ...cached,
    generate_titles: true,
    providers: { 'claude-code': { env: {}, accounts: { personal: existing, work: added } } },
  }
  setSettings(cached as Settings)
  accountSettingsCall = (method, params) => {
    if (method === 'settings.get') return daemon
    if (method === 'providers.accounts.list') return { accounts: [] }
    if (method !== 'settings.update') throw new Error(`Unexpected call ${method}`)
    const next = (params as { settings: AccountSettings }).settings
    const provider = next.providers['claude-code']
    const account = provider?.default_account
    if (account && !provider.accounts?.[account]) throw new Error(`Account '${account}' is unavailable. Choose another account in Settings.`)
    daemon = next
    return daemon
  }
  try {
    await updateProviderSettings('claude-code', (provider) => ({ ...provider, default_account: 'work' }))
    expect(daemon.providers['claude-code']).toEqual({ env: {}, accounts: { personal: existing, work: added }, default_account: 'work' })
    expect(daemon.generate_titles).toBe(true)
    expect(latestSettings()?.providers).toEqual(daemon.providers)
  } finally {
    accountSettingsCall = undefined
  }
})

test('retrySettingsRead keeps readError separate from save error and recovers when settings.get succeeds', async () => {
  const nextDoc: Doc = { generate_titles: true, worktrees_default: true, providers: {} }
  let fail = true
  accountSettingsCall = (method) => {
    if (method !== 'settings.get') throw new Error(`Unexpected call ${method}`)
    if (fail) throw new Error('daemon unreachable')
    return nextDoc
  }
  try {
    await retrySettingsRead()
    expect(latestReadError()?.action).toBe('read the settings')
    expect(latestError()).toBeNull()
    fail = false
    await retrySettingsRead()
    expect(latestReadError()).toBeNull()
    expect(doc()).toEqual(nextDoc)
  } finally {
    accountSettingsCall = undefined
  }
})
