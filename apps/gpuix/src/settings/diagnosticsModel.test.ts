// Diagnostics pump rows (#149): ingress loss alone earns a row and is named
// in plain words, separate from quarantined updates and from the terminal
// updates that could not be queued.
import { describe, expect, test } from 'bun:test'
import type { ProviderPumpHealth } from '../../../../packages/koko-client/src/types.ts'
import { diagnosticsSpoken, ingressLost, pumpDescription, pumpNeedsRow, pumpStateLabel } from './diagnosticsModel.ts'

const pump = (patch: Partial<ProviderPumpHealth> = {}): ProviderPumpHealth => ({
  thread_id: 'thread-1' as ProviderPumpHealth['thread_id'],
  state: 'healthy',
  consecutive_failures: 0,
  accepted: 10,
  quarantined: 0,
  ...patch,
})

describe('diagnostics pump rows', () => {
  test('a healthy pump with nothing lost earns no row', () => {
    expect(pumpNeedsRow(pump())).toBe(false)
    expect(pumpNeedsRow(pump({ ingress_dropped: 0, ingress_evicted: 0, ingress_terminal_overflow: 0 }))).toBe(false)
  })

  test('ingress loss alone earns a row and does not read as recovered', () => {
    const lost = pump({ ingress_dropped: 2, ingress_evicted: 1 })
    expect(ingressLost(lost)).toBe(3)
    expect(pumpNeedsRow(lost)).toBe(true)
    expect(pumpDescription(lost)).toBe('3 updates dropped from the queue')
    expect(pumpStateLabel(lost)).toBe('Output lost')
  })

  test('terminal overflow is named apart from ordinary queue loss', () => {
    const lost = pump({ ingress_dropped: 1, ingress_terminal_overflow: 1 })
    expect(pumpDescription(lost)).toBe('1 update dropped from the queue · 1 important update could not be queued')
  })

  test('quarantined and queue loss read as one line, oldest loss first', () => {
    const both = pump({ state: 'degraded', quarantined: 2, ingress_evicted: 3, ingress_terminal_overflow: 1 })
    expect(pumpDescription(both)).toBe(
      '3 updates dropped from the queue · 1 important update could not be queued · 2 updates could not be saved',
    )
    expect(pumpStateLabel(both)).toBe('Degraded')
  })

  test('older daemons without ingress counters keep the old row', () => {
    const old = pump({ quarantined: 1 })
    expect(ingressLost(old)).toBe(0)
    expect(pumpNeedsRow(old)).toBe(true)
    expect(pumpDescription(old)).toBe('1 update could not be saved')
    expect(pumpStateLabel(old)).toBe('Recovered')
  })

  test('a degraded pump with no counts yet still says something plain', () => {
    expect(pumpDescription(pump({ state: 'degraded' }))).toBe('Output saving is having trouble')
    expect(pumpStateLabel(pump({ state: 'recovering' }))).toBe('Recovering')
    expect(pumpStateLabel(pump({ state: 'starting', ingress_dropped: 1 }))).toBe('Starting')
  })
})

describe('diagnostics spoken results', () => {
  const base = { entries: null, pumps: 0, loading: false, clearing: false }

  test('loading, empty, settled, and clearing each speak once', () => {
    expect(diagnosticsSpoken({ ...base, loading: true })).toBe('Reading diagnostics.')
    expect(diagnosticsSpoken({ ...base, entries: 0 })).toBe('Diagnostics ready. Nothing has been captured.')
    expect(diagnosticsSpoken({ ...base, entries: 1 })).toBe('Diagnostics ready. 1 unrecognized provider event type.')
    expect(diagnosticsSpoken({ ...base, entries: 3, pumps: 1 })).toBe(
      'Diagnostics ready. 3 unrecognized provider event types. 1 session with lost agent output.',
    )
    expect(diagnosticsSpoken({ ...base, entries: 0, pumps: 2 })).toBe(
      'Diagnostics ready. Nothing has been captured. 2 sessions with lost agent output.',
    )
    expect(diagnosticsSpoken({ ...base, entries: 3, clearing: true })).toBe('Clearing diagnostics.')
  })

  test('a re-read replaces the standing count instead of leaving it current', () => {
    expect(diagnosticsSpoken({ ...base, entries: 3, loading: true })).toBe('Reading diagnostics.')
  })
})
