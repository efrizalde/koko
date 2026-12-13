import type { ProviderInstance, UsageLimitsResult } from '../../../../packages/koko-client/src/types.ts'
import { limitsForAccount } from '../shared/lib/accountUi.ts'
import { isCliInstance } from '../shared/lib/accounts.ts'

export function threadLimits(result: UsageLimitsResult, provider: ProviderInstance) {
  const accounts = result.accounts ?? []
  const singleCli = isCliInstance(provider.instance) && !accounts.some(entry => entry.provider === provider.kind)
  return limitsForAccount({ provider, is_default: singleCli }, accounts, result.providers)
}

export function capacity(total: number | null, available: number | null) {
  if (total == null || available == null || total <= 0 || available < 0 || available > total) return null
  const used = total - available
  return { used, total, available, percent: used / total * 100 }
}
