// Model comparison (#42): one prompt run on several models at once. A selection
// is one route (agent account, model, effort); the draft keeps the set, so it
// travels with the draft when the new chat moves to another machine's project
// instead of resetting. At send time each route is resolved against the target
// machine's accounts: the same account there (matched by identity key), else
// that machine's own login for the agent. No React: tests load it directly.
import { CLI_INSTANCE } from '../shared/lib/accounts.ts'
import type { AccountSummary, ProviderInstance, ProviderKind } from '../../../../packages/koko-client/src/types.ts'

export interface CompareSelection {
  provider: ProviderInstance
  /** The account's identity key (`<kind>:<email>`), when the picker knew it: how the same account is found on another machine. */
  accountKey?: string
  /** Pin this account at send; unset follows the target machine's default for the agent. */
  pinAccount?: boolean
  model?: string
  effort?: string
}

/** Enough runs to compare, few enough that one send cannot fill the disk with worktrees by accident. */
export const MAX_COMPARE_RUNS = 8

export const compareKey = (selection: CompareSelection) =>
  `${selection.provider.kind}:${selection.provider.instance}:${selection.model ?? ''}`

/**
 * Shift-clicking a model toggles it in the set. The first toggle seeds the set
 * with the draft's current route too, so the count the picker shows is the
 * number of runs sending will start, primary included. Toggling the last
 * extras away leaves a single route, which is an ordinary send again.
 */
export function toggleCompare(
  selections: readonly CompareSelection[],
  current: CompareSelection,
  clicked: CompareSelection,
): CompareSelection[] {
  const seed = selections.length ? [...selections] : [current]
  const key = compareKey(clicked)
  // Shift-clicking the current model first just marks it as the set's first run.
  if (!selections.length && key === compareKey(current)) return seed
  const at = seed.findIndex((selection) => compareKey(selection) === key)
  if (at >= 0) seed.splice(at, 1)
  else if (seed.length < MAX_COMPARE_RUNS) seed.push(clicked)
  return seed
}

/**
 * The primary route changed after the set was picked (effort stepped, another
 * model or account chosen): the entry that was the primary follows it, so the
 * run that starts is the route the chip shows, not the one captured earlier.
 * A primary that is not in the set leaves the set alone. Landing on a route
 * already in the set merges the two entries into the new one.
 */
export function retargetCompare(
  selections: readonly CompareSelection[],
  previous: CompareSelection,
  next: CompareSelection,
): CompareSelection[] {
  const previousKey = compareKey(previous)
  if (!selections.some((selection) => compareKey(selection) === previousKey)) return [...selections]
  const out: CompareSelection[] = []
  const seen = new Set<string>()
  for (const selection of selections) {
    const entry = compareKey(selection) === previousKey ? next : selection
    const key = compareKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

/**
 * A set shrunk to one route that is not the draft's current route: that route
 * is the one left standing, so it becomes the draft's route. Otherwise the
 * ordinary send that follows would run the unchecked current model instead.
 */
export function soleCompareRoute(
  selections: readonly CompareSelection[],
  current: CompareSelection,
): CompareSelection | undefined {
  return selections.length === 1 && compareKey(selections[0]!) !== compareKey(current)
    ? selections[0]
    : undefined
}

/** The set as stored on the draft: duplicates dropped, capped, malformed entries (an older draft) ignored. */
export function normalizeCompare(value: unknown): CompareSelection[] {
  if (!Array.isArray(value)) return []
  const out: CompareSelection[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const selection = entry as CompareSelection | null
    if (!selection?.provider?.kind || typeof selection.provider.instance !== 'string') continue
    const key = compareKey(selection)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(selection)
    if (out.length >= MAX_COMPARE_RUNS) break
  }
  return out
}

export interface ResolvedCompareRun {
  provider: ProviderInstance
  pinAccount: boolean
  model?: string
  effort?: string
}

/**
 * One route on the machine the runs start on. A pinned account is matched by
 * identity key first, then by an instance id that machine also lists; when
 * neither is there the run uses that machine's own login for the agent rather
 * than naming an account it does not have. An unpinned route always sends as
 * the machine's default (`pin_account` off), like an ordinary draft send.
 */
export function resolveCompareRun(selection: CompareSelection, accounts: readonly AccountSummary[]): ResolvedCompareRun {
  const { kind, instance } = selection.provider
  const base = { model: selection.model, effort: selection.effort }
  if (!selection.pinAccount && instance === CLI_INSTANCE) {
    return { provider: { kind, instance: CLI_INSTANCE }, pinAccount: false, ...base }
  }
  const listed = (candidate: string) =>
    accounts.some((account) => account.provider.kind === kind && account.provider.instance === candidate)
  const same = selection.accountKey
    ? accounts.find((account) => account.provider.kind === kind && account.key === selection.accountKey)
    : undefined
  if (same) return { provider: { kind, instance: same.provider.instance }, pinAccount: true, ...base }
  if (instance !== CLI_INSTANCE && listed(instance)) {
    return { provider: { kind, instance }, pinAccount: true, ...base }
  }
  if (!accounts.length && instance !== CLI_INSTANCE) {
    // The target's accounts have not been read yet; the route stands as picked
    // rather than silently switching accounts.
    return { provider: { kind, instance }, pinAccount: true, ...base }
  }
  return { provider: { kind, instance: CLI_INSTANCE }, pinAccount: false, ...base }
}

/** Whether every route's agent is available on the target machine; the first that is not, by kind. */
export function unavailableCompareKind(
  selections: readonly CompareSelection[],
  available: readonly { kind: ProviderKind; available: boolean }[],
): ProviderKind | undefined {
  return selections.find(
    (selection) => !available.some((provider) => provider.kind === selection.provider.kind && provider.available),
  )?.provider.kind
}
