// The new chat's account, as the machine it runs on knows it. Account ids belong to one machine; the same account
// on another machine has its own id there, matched by identity (`<kind>:<email>`, `accounts/unified.ts`). No React: tests
// load it directly.
import { CLI_INSTANCE } from '../shared/lib/accounts.ts'
import type { AccountSummary, ProviderInstance, ProviderKind, ProviderStatus, Settings } from '../../../../packages/koko-client/src/types.ts'
import { savedProvider } from '../../../../packages/koko-client/src/unifiedProviders.ts'

export type DraftProvider = ProviderInstance & { pinAccount?: boolean }

/** Key for a draft's remembered model/effort: per instance for ACP agents, per kind otherwise. */
export const draftModelKey = (provider: ProviderInstance): string =>
  provider.kind === 'acp' ? `acp:${provider.instance}` : provider.kind

const listed = (accounts: readonly AccountSummary[], kind: ProviderKind, instance: string) =>
  accounts.some((account) => account.provider.kind === kind && account.provider.instance === instance)

/** The draft chose this account itself, rather than following the machine's defaults. */
const pinned = (provider: DraftProvider) => provider.pinAccount ?? provider.instance !== CLI_INSTANCE

/**
 * The draft's account once its machine changes from the one with `from` accounts to the one with `to`: the same account
 * there when it has it; otherwise the draft follows that machine's defaults (`draftProvider` reads them: its default
 * account for the agent, else its CLI account). `null` while `to` is not known yet.
 */
export function draftAccountOn(provider: DraftProvider, from: readonly AccountSummary[], to: readonly AccountSummary[]): DraftProvider | null {
  if (!to.length) return null
  const follow = { kind: provider.kind, instance: CLI_INSTANCE, pinAccount: false }
  if (!pinned(provider)) return follow
  // A named account id both machines list is one account; each machine's CLI account is its own login.
  if (provider.instance !== CLI_INSTANCE && listed(to, provider.kind, provider.instance)) return { ...provider, pinAccount: true }
  const key = from.find((account) => account.provider.kind === provider.kind && account.provider.instance === provider.instance)?.key
  const same = key ? to.find((account) => account.provider.kind === provider.kind && account.key === key) : undefined
  return same ? { kind: provider.kind, instance: same.provider.instance, pinAccount: true } : follow
}

/**
 * The agent and account a new chat shows and sends with on its machine: the draft's choice while that machine lists it,
 * else the machine's default account for the agent (per project, then global), else its CLI account. An account the
 * machine doesn't list is never returned, so the picker never marks one the send won't use.
 */
export function draftProvider({ stored, available, accounts, settings, projectPath }: {
  stored: DraftProvider | null
  available: readonly ProviderStatus[]
  /** Empty while the machine's accounts are being read: the draft's choice stands until they arrive. */
  accounts: readonly AccountSummary[]
  settings: Settings | null
  projectPath?: string
}): ProviderInstance | null {
  const known = (kind: ProviderKind, instance: string) => instance === CLI_INSTANCE || !accounts.length || listed(accounts, kind, instance)
  const acpInstanceFor = (preferred?: string | null): string | null => {
    if (preferred && preferred !== CLI_INSTANCE && known('acp', preferred)) return preferred
    const config = settings?.providers.acp
    const chosen = (projectPath ? config?.project_accounts?.[projectPath] : undefined) ?? config?.default_account
    if (chosen && chosen !== CLI_INSTANCE && known('acp', chosen)) return chosen
    return accounts.find((account) => account.provider.kind === 'acp' && account.provider.instance !== CLI_INSTANCE)?.provider.instance ?? null
  }
  const instanceFor = (kind: ProviderKind) => {
    const config = settings?.providers[kind]
    const chosen = (projectPath ? config?.project_accounts?.[projectPath] : undefined) ?? config?.default_account ?? CLI_INSTANCE
    return known(kind, chosen) ? chosen : CLI_INSTANCE
  }
  if (stored && available.some((p) => p.kind === stored.kind)) {
    if (stored.kind === 'acp') {
      const instance = acpInstanceFor(stored.instance)
      if (instance) return { kind: 'acp', instance }
    } else if ((stored.pinAccount || stored.instance !== CLI_INSTANCE) && known(stored.kind, stored.instance)) {
      return { kind: stored.kind, instance: stored.instance }
    } else {
      return { kind: stored.kind, instance: instanceFor(stored.kind) }
    }
  }
  const usable = (candidate: ProviderStatus | undefined) => candidate && (candidate.kind !== 'acp' || acpInstanceFor() !== null) ? candidate : undefined
  const pick =
    (stored?.kind !== 'acp' ? usable(savedProvider(available, stored?.kind)) : undefined)
    ?? usable(savedProvider(available, settings?.default_provider))
    ?? available.find((candidate) => candidate.kind !== 'acp' || acpInstanceFor() !== null)
  if (!pick) return null
  if (pick.kind === 'acp') {
    const instance = acpInstanceFor()
    return instance ? { kind: 'acp', instance } : null
  }
  return { kind: pick.kind, instance: instanceFor(pick.kind) }
}

/** The account `threads.create` gets: the shown one when the draft chose it, else the machine's default (`pin_account` off). ACP agents always pin their instance. */
export function draftSendAccount(stored: DraftProvider | null, provider: ProviderInstance): { provider: ProviderInstance; pin: boolean } {
  if (provider.kind === 'acp') return { provider, pin: true }
  const pin = !!stored && provider.kind === stored.kind && provider.instance === stored.instance && pinned(stored)
  return { provider: pin ? provider : { ...provider, instance: CLI_INSTANCE }, pin }
}
