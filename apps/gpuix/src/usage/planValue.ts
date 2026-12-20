import type { Period } from './activity.ts'

/** Monthly plan price the person set, per agent kind. */
export type PlanPrices = Record<string, number>

/**
 * List prices for plans an account reports, per agent kind, keyed by the
 * plan name lowercased. Empty on purpose: no plan list price is evidenced
 * in this repo, and prices vary by region, so none is guessed here. Add a
 * price only with a source the owner has checked. A read price is always
 * labeled in the UI and a price set by hand wins over it.
 */
export const KNOWN_PLAN_PRICES: Record<string, Record<string, number>> = {}

export function knownPlanPrice(kind: string, plan: string | undefined, table = KNOWN_PLAN_PRICES): number | null {
  if (!plan) return null
  const price = table[kind]?.[plan.trim().toLowerCase()]
  return price !== undefined && Number.isFinite(price) && price > 0 ? price : null
}

export type EffectivePrice = { price: number; source: 'set' | 'read' }

/** A price set by hand wins over a price read from the account. */
export function effectivePrice(manual: number | undefined, read: number | null): EffectivePrice | null {
  if (manual !== undefined && Number.isFinite(manual) && manual > 0) return { price: manual, source: 'set' }
  if (read !== null && Number.isFinite(read) && read > 0) return { price: read, source: 'read' }
  return null
}

/** Keep only usable prices from whatever was stored. */
export function cleanPrices(raw: unknown): PlanPrices {
  if (!raw || typeof raw !== 'object') return {}
  const prices: PlanPrices = {}
  for (const [kind, value] of Object.entries(raw as Record<string, unknown>)) {
    const price = Number(value)
    if (Number.isFinite(price) && price > 0) prices[kind] = price
  }
  return prices
}

/**
 * The old single plan cost moves to the one agent with turns. With zero or
 * several such agents it stays unassigned, so it is never counted twice or
 * attached to the wrong agent silently.
 */
export function migrateLegacy(legacy: number | null, agentKinds: string[]): { prices: PlanPrices; unassigned: number | null } {
  if (legacy === null || !Number.isFinite(legacy) || legacy <= 0) return { prices: {}, unassigned: null }
  if (agentKinds.length === 1) return { prices: { [agentKinds[0]!]: legacy }, unassigned: null }
  return { prices: {}, unassigned: legacy }
}

/** Subscription cost for the period, or null when no multiple can be shown. */
export function periodCost(monthly: number, period: Period): number | null {
  if (period === 'all' || !(monthly > 0)) return null
  return monthly * (period === '24h' ? 1 : Number(period)) / 30
}

export function valueMultiple(cost: number, monthly: number, period: Period): number | null {
  const spent = periodCost(monthly, period)
  return spent ? cost / spent : null
}

/** Combined multiple over the agents that have a price. Unpriced agents stay out. */
export function combinedMultiple(agents: { cost: number; monthly: number | null }[], period: Period): number | null {
  let cost = 0
  let spent = 0
  for (const agent of agents) {
    if (agent.monthly === null) continue
    const part = periodCost(agent.monthly, period)
    if (part === null) return null
    cost += agent.cost
    spent += part
  }
  return spent > 0 ? cost / spent : null
}
