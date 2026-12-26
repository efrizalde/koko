import { setupBusy, type SetupPhase } from './setup.ts'

/** Spoken summary for Connect your other machines. Silent while the Working row names the first check and beside a failed check with no rows, then counts by state so a machine settling re-announces. */
const STATES = [
  ['connected', (phase: SetupPhase) => phase === 'ready'],
  ['waiting', setupBusy],
  ['access needed', (phase: SetupPhase) => phase === 'access'],
  ['not installed', (phase: SetupPhase) => phase === 'install'],
  ['switched off', (phase: SetupPhase) => phase === 'off'],
  ['needs attention', (phase: SetupPhase) => phase === 'error'],
  ['canceled', (phase: SetupPhase) => phase === 'canceled'],
] as const

export function machineSetupSpoken(discovering: boolean, phases: readonly SetupPhase[], failed: boolean, emptyText: string): string {
  if (discovering) return phases.length ? 'Checking saved connections.' : ''
  if (!phases.length) return failed ? '' : emptyText
  const parts = STATES
    .map(([label, match]) => [phases.filter(match).length, label] as const)
    .filter(([n]) => n > 0)
    .map(([n, label]) => `${n} ${label}`)
  const noun = phases.length === 1 ? 'saved connection' : 'saved connections'
  return `${phases.length} ${noun}. ${parts.join(', ')}.`
}
