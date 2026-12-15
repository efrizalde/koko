import { expect, test } from 'bun:test'
import type { MachineMemory } from '../../../../packages/koko-client/src/types.ts'
import { breakdownLine, contributorRows, pressureLabel, warningSummary } from './memoryPressure.ts'

const gib = 2 ** 30
const memory: MachineMemory = {
  pressure: 'warning',
  warning: true,
  threshold_bytes: 3 * gib,
  total_bytes: 4 * gib,
  desktop_bytes: gib / 4,
  daemon_bytes: gib / 4,
  agents_bytes: 3 * gib,
  terminals_bytes: gib / 2,
  contributors: [
    { thread_id: 't-big', title: 'Big refactor', provider: 'claude-code', bytes: 2 * gib, processes: 5 },
    { provider: 'opencode', shared: true, bytes: gib, processes: 2 },
    { bytes: gib / 2, processes: 1 },
  ],
}

test('the warning names the estimate and the largest threads with their share', () => {
  expect(warningSummary(memory)).toContain('estimated 4.0 GiB')
  expect(warningSummary(memory)).toContain('about 3.0 GiB of it agents')
  expect(contributorRows(memory, 3)).toEqual([
    { label: 'Big refactor', detail: '~2.0 GiB · 50%', threadId: 't-big' },
    { label: 'OpenCode (shared)', detail: '~1.0 GiB · 25%', threadId: null },
    { label: 'Other agents', detail: '~512.0 MiB · 13%', threadId: null },
  ])
})

test('no warning, no summary; diagnostics still report the pressure', () => {
  expect(warningSummary({ ...memory, warning: false })).toBeNull()
  expect(warningSummary(undefined)).toBeNull()
  expect(pressureLabel('normal')).toBe('Normal')
  expect(pressureLabel('critical')).toBe('Critical')
  expect(pressureLabel('unknown')).toBe('Not reported')
  expect(breakdownLine(memory)).toContain('agents ~3.0 GiB')
  expect(breakdownLine({ pressure: 'normal', warning: false, threshold_bytes: 3 * gib })).toBeNull()
})
