// The helper-health notice names affected features, per-candidate reasons,
// and the substitute that covered (#297).
import { describe, expect, test } from 'bun:test'
import type { HelperCandidateHealth } from '../../../../packages/koko-client/src/types.ts'
import { affectedFeatures, candidateLine, helperHealthTitle } from './helperHealthModel.ts'

const candidate = (patch: Partial<HelperCandidateHealth> = {}): HelperCandidateHealth => ({
  kind: 'codex',
  failure: 'configuration',
  reason: 'Codex is disabled in Settings',
  consecutive_failures: 1,
  failures_in_window: 1,
  features: ['thread_titles'],
  ...patch,
})
const label = (kind: string) => (kind === 'claude-code' ? 'Claude Code' : kind)

describe('helper health notice', () => {
  test('names every affected feature once, in order', () => {
    const candidates = [
      candidate({ features: ['commit_messages', 'thread_titles'] }),
      candidate({ kind: 'claude-code', features: ['thread_titles', 'pull_request_text'] }),
    ]
    expect(affectedFeatures(candidates)).toBe('thread titles, commit messages and pull request text')
    expect(helperHealthTitle(candidates)).toBe('Generated thread titles, commit messages and pull request text need attention')
  })

  test('a disabled configured provider names its substitute', () => {
    expect(candidateLine(candidate({ substitute: 'claude-code' }), label)).toBe(
      'Codex is disabled in Settings · Claude Code is generating instead',
    )
  })

  test('a paused candidate says how long, a warning says the window', () => {
    expect(candidateLine(candidate({ failure: 'deterministic', reason: 'Codex: not signed in', paused_for_ms: 42_000 }), label)).toBe(
      'Codex: not signed in · paused for 42s',
    )
    expect(candidateLine(candidate({ failure: 'runtime', reason: 'Codex: timed out', failures_in_window: 3 }), label)).toBe(
      'Codex: timed out · 3 of the last 10 requests failed',
    )
  })
})
