import {readAccounts} from '../requests/accounts.ts'
// Accounts of each agent for the environment this window shows, and their plan limits
// (`state/accounts.ts` + the per-account half of `state/usageLimits.ts`).
//
// The daemon answers `providers.accounts.list`; a daemon that predates it answers
// "method not found" and the list is then built read-only from settings (`legacy`).
// Reads happen when a surface that shows accounts opens (Settings › Accounts, the
// rail usage card, the Add account sheet) and after every change; an idle window never
// polls, because a list asks the daemon to probe each account's identity.
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { legacyAccounts } from '../shared/lib/accounts.ts'
import { USAGE_LIMITS_CHANGED_NOTIFICATION, type AccountSummary, type ProviderInstance, type ProviderKind, type ProviderLimits, type ProviderSettings, type Settings, type UnfollowedDefault, type UsageLimitsParams, type UsageLimitsResult } from '../../../../packages/koko-client/src/types.ts'
import { useNav } from '../nav/store.ts'
import { getClient, useApp } from '../state.ts'
import { setSettings, useSettings } from '../settings/store.ts'
import { refreshComposerAccounts } from '../composer/store.ts'

interface State {
  accounts: AccountSummary[]
  /** The shared defaults this machine doesn't run on. */
  unfollowed: UnfollowedDefault[]
  /** The daemon has no `providers.accounts.list`: read-only accounts from settings. */
  legacy: boolean
  loaded: boolean
  /** `kind:instance` of an account that was just added; its row flashes once. */
  flash: string | null
  /** Per-account plan limits (`instance` set), from the asks that requested them. */
  limits: ProviderLimits[]
  /** Element id the Usage page scrolls to when it opens. */
  usageAnchor: string | null
}
const EMPTY: State = { accounts: [], unfollowed: [], legacy: false, loaded: false, flash: null, limits: [], usageAnchor: null }
let state: State = EMPTY
const listeners = new Set<() => void>()
const emit = (patch: Partial<State>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const select = <T,>(pick: (s: State) => T) => useSyncExternalStore(subscribe, () => pick(state))
let generation = 0
let defaultsEpoch = 0
let knownProviders: Settings['providers'] | null = null

const isMethodNotFound = (error: unknown) => /method not found|-32601/i.test(errorMessage(error))
const inflight = new Map<string, Promise<boolean>>()

/** Project saved `default_account` values onto `accounts`, keeping the original reference when nothing changed. */
export function withDefaultAccounts(accounts: readonly AccountSummary[], providers: Settings['providers'] | undefined): AccountSummary[] {
  if (!providers) return accounts as AccountSummary[]
  let changed = false
  const next = accounts.map((account) => {
    const chosen = providers[account.provider.kind]?.default_account || 'default'
    const is_default = account.provider.instance === chosen
    if (account.is_default === is_default) return account
    changed = true
    return { ...account, is_default }
  })
  return changed ? next : (accounts as AccountSummary[])
}

/** Apply saved `default_account` values to the cached account list immediately without re-probing. */
export function applyLocalDefaults(settings: Pick<Settings, 'providers'> | null | undefined) {
  if (!settings?.providers) return
  defaultsEpoch++
  knownProviders = settings.providers
  const next = withDefaultAccounts(state.accounts, settings.providers)
  if (next === state.accounts) return
  emit({ accounts: next })
  void refreshComposerAccounts(next)
}

/**
 * Read the account list. Resolves true when the list is current, false when the daemon
 * could not be reached (the last list stays). Concurrent asks share one call.
 */
export function refreshAccounts({ probe = false }: { probe?: boolean } = {}): Promise<boolean> {
  const client = getClient()
  if (!client) return Promise.resolve(false)
  const key = String(probe)
  const running = inflight.get(key)
  if (running) return running
  const at = generation
  const atDefaults = defaultsEpoch
  const request = (async () => {
    try {
      const result = await readAccounts(client,probe)
      if (generation === at) {
        const raw = result.accounts ?? []
        const accounts = defaultsEpoch !== atDefaults && knownProviders ? withDefaultAccounts(raw, knownProviders) : raw
        emit({ accounts, unfollowed: result.unfollowed_defaults ?? [], legacy: false, loaded: true })
        void refreshComposerAccounts(accounts)
      }
      return true
    } catch (error) {
      if (isMethodNotFound(error)) { if (generation === at) emit({ accounts: [], unfollowed: [], legacy: true, loaded: true }); return true }
      return false
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, request)
  return request
}

// ── Reading ──────────────────────────────────────────────────────────────────

/** Loads the list the first time a surface that shows accounts mounts, and when a sign-in finishes. */
export function useAccountsFeed() {
  const open = useApp((s) => s.status === 'open')
  useEffect(() => {
    const client = getClient()
    if (!open || !client) return
    void refreshAccounts()
    return client.onNotification('providers.accounts.login.changed', (params) => {
      if ((params as { phase?: string }).phase === 'signed_in') void refreshAccounts()
    })
  }, [open])
}

export const useAccountsLegacy = () => select((s) => s.legacy)
export const useAccountsLoaded = () => select((s) => s.loaded)
export const useUnfollowedDefaults = () => select((s) => s.unfollowed)

/** Every account of the environment, or only one agent's. CLI account first, then named accounts. */
export function useAccounts(kind?: ProviderKind): AccountSummary[] {
  // Only the two fields read here, so the always-mounted rail does not re-render on a flash or a load flag.
  const list = select((s) => s.accounts)
  const legacy = select((s) => s.legacy)
  const { settings } = useSettings()
  const providers = useNav((s) => s.providers)
  return useMemo(() => {
    let all = list
    if (legacy) {
      const kinds = providers.length ? providers.map((p) => p.kind) : (Object.keys(settings?.providers ?? {}) as ProviderKind[])
      all = legacyAccounts(settings?.providers, kinds)
    }
    return kind ? all.filter((account) => account.provider.kind === kind) : all
  }, [list, legacy, providers, settings, kind])
}

let flashTimer: ReturnType<typeof setTimeout> | undefined
/** Flash the row of a newly added account once (600 ms). */
export function flashAccount(kind: ProviderKind, instance: string) {
  clearTimeout(flashTimer)
  emit({ flash: `${kind}:${instance}` })
  flashTimer = setTimeout(() => emit({ flash: null }), 900)
}
export const useAccountFlash = (kind: ProviderKind, instance: string) => select((s) => s.flash === `${kind}:${instance}`)

// ── Changing ─────────────────────────────────────────────────────────────────

/** Save a change to one agent's provider settings. Start from the daemon's current
 * document because accounts can change while the Settings page is closed.
 */
export async function updateProviderSettings(kind: ProviderKind, change: (current: ProviderSettings) => ProviderSettings): Promise<void> {
  const client = getClient()
  if (!client) throw new Error('Not connected to kokod')
  const settings = await client.call('settings.get', {})
  const next = { ...settings, providers: { ...settings.providers, [kind]: change(settings.providers[kind] ?? { env: {} }) } }
  setSettings(await client.call('settings.update', { settings: next, base: settings }))
  await refreshAccounts()
}

// ── Account limits ───────────────────────────────────────────────────────────

/** Newer per-account entries replace older ones; accounts nobody asked about this time stay as they were. */
export function mergeAccountLimits(previous: ProviderLimits[], incoming: ProviderLimits[] | undefined): ProviderLimits[] {
  if (!incoming?.length) return previous
  const key = (entry: ProviderLimits) => `${entry.provider}:${entry.instance ?? ''}`
  const merged = new Map(previous.map((entry) => [key(entry), entry]))
  for (const entry of incoming) merged.set(key(entry), entry)
  return [...merged.values()]
}

/**
 * Read per-account limits. `refresh` re-reads now (each read can start the agent's CLI, so ask only
 * while a surface that shows them is open); without it the daemon answers from its cache.
 */
export function askAccountLimits({ refresh = false }: { refresh?: boolean } = {}) {
  readAccountLimits({ all_accounts: true, ...(refresh ? { refresh: true } : {}) })
}

/** Like `askAccountLimits` for the listed accounts only, answered from the daemon's cache (`loadAccountLimits`). */
export function loadAccountLimits(instances: ProviderInstance[]) {
  readAccountLimits({ instances })
}

function readAccountLimits(extra: Pick<UsageLimitsParams, 'all_accounts' | 'refresh' | 'instances'>) {
  const client = getClient()
  if (!client) return
  const at = generation
  void client.call('usage.limits', { cached: true, ...extra }).then(
    (result) => { if (generation === at) emit({ limits: mergeAccountLimits(state.limits, result.accounts) }) },
    () => { /* keep the last values; the next ask or notification catches up */ },
  )
}

/** Follow `usage.limits.changed` for per-account entries while a surface that shows them is mounted. */
export function useAccountLimitEntries(): ProviderLimits[] {
  const open = useApp((s) => s.status === 'open')
  useEffect(() => {
    const client = getClient()
    if (!open || !client) return
    return client.onNotification(USAGE_LIMITS_CHANGED_NOTIFICATION, (params) => emit({ limits: mergeAccountLimits(state.limits, (params as UsageLimitsResult).accounts) }))
  }, [open])
  return select((s) => s.limits)
}

// ── Usage page link ──────────────────────────────────────────────────────────

export const usageAnchorId = (kind: ProviderKind, instance: string) => `usage-account-${kind}-${instance}`

/** Remember which account's card the Usage page should scroll to when it opens. */
export function setUsageAnchor(kind: ProviderKind, instance: string) { emit({ usageAnchor: usageAnchorId(kind, instance) }) }

/** The anchor the Usage page should scroll to, once; null when there is none. */
export function takeUsageAnchor(): string | null {
  const anchor = state.usageAnchor
  if (anchor) emit({ usageAnchor: null })
  return anchor
}
