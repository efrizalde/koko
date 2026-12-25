// Which provider event pumps earn a Diagnostics row, and what the row says
// (#149). Pure, so the wording is testable without a daemon. Ingress loss
// counts on its own: updates dropped from a bounded queue never reached the
// pump, so they are not in the quarantined count, and a session can lose
// them while its pump stays healthy.
import type { ProviderPumpHealth } from '../../../../packages/koko-client/src/types.ts'

/** Updates lost before the pump saw them: dropped, evicted, or terminal overflow. */
export function ingressLost(pump: ProviderPumpHealth): number {
  return (pump.ingress_dropped ?? 0) + (pump.ingress_evicted ?? 0) + (pump.ingress_terminal_overflow ?? 0)
}

/** Only pumps with something to report earn a row. A recovered pump keeps
 * its row while it lives, so the forensic counts stay visible. */
export function pumpNeedsRow(pump: ProviderPumpHealth): boolean {
  return pump.state === 'degraded' || pump.state === 'recovering' || pump.quarantined > 0 || ingressLost(pump) > 0
}

const updates = (count: number) => `${count} update${count === 1 ? '' : 's'}`

/** One plain line naming each kind of loss once, in the order it happened:
 * queue loss first, then updates that reached the pump but could not be
 * saved. Terminal overflow stays separate because those are the updates
 * transcript state cannot lose. */
export function pumpDescription(pump: ProviderPumpHealth): string {
  const parts: string[] = []
  const queued = (pump.ingress_dropped ?? 0) + (pump.ingress_evicted ?? 0)
  if (queued > 0) parts.push(`${updates(queued)} dropped from the queue`)
  const terminal = pump.ingress_terminal_overflow ?? 0
  if (terminal > 0) parts.push(`${terminal} important update${terminal === 1 ? '' : 's'} could not be queued`)
  if (pump.quarantined > 0) parts.push(`${updates(pump.quarantined)} could not be saved`)
  return parts.length ? parts.join(' · ') : 'Output saving is having trouble'
}

/** The quiet state word at the row edge. A healthy pump that only lost
 * queue updates never degraded, so it is not "Recovered". */
export function pumpStateLabel(pump: ProviderPumpHealth): string {
  if (pump.state === 'degraded') return 'Degraded'
  if (pump.state === 'recovering') return 'Recovering'
  if (pump.state === 'starting') return 'Starting'
  return pump.quarantined > 0 ? 'Recovered' : 'Output lost'
}
