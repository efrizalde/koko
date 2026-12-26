// Which arcs a rail usage ring draws. Both a 5h and a weekly window split the
// ring; a provider with only one of those windows, like Grok Build's weekly
// allowance, fills the whole circle from its tightest limit.
import type { ProviderLimits } from '../../../../packages/koko-client/src/types.ts'
import { bindingLimit, windowLabel } from '../shared/lib/providerUsage.ts'

type Limit = ProviderLimits['limits'][number]

export type RailWindow = { half: 'top' | 'bottom' | undefined; label: string; used: number | null }

export function railWindows(limits: readonly Limit[], now: number): RailWindow[] {
  const session = limits.filter(limit => windowLabel(limit) === '5h')
  const weekly = limits.filter(limit => windowLabel(limit) === 'Weekly')
  const used = (group: readonly Limit[]) => bindingLimit(group, now)?.used ?? null
  if (!session.length || !weekly.length) return [{ half: undefined, label: '', used: used(limits) }]
  return [
    { half: 'top', label: '5h', used: used(session) },
    { half: 'bottom', label: 'Weekly', used: used(weekly) },
  ]
}
