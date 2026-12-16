import type { ListedSchedule } from '../schedules/homes.ts'

export function sampleSchedule(revision = 1): ListedSchedule {
  return {
    id: 'clean', holder: '', name: 'Koko dev clean (dry run)', project_id: 'project',
    provider: { kind: 'claude-code', instance: 'default' }, model: 'claude-haiku-5-5',
    missed: 'skip', permission_mode: 'auto', effort: 'low', machine: { kind: 'home' }, thread_policy: 'new_each',
    timing: { kind: 'daily', time: '11:59' }, time_zone: 'Asia/Jakarta',
    prompt: [
      'Check how much space the Koko checkout uses.',
      'Run node scripts/dev-clean.mjs in dry-run mode.',
      'Leave all files untouched.',
      'Report the total reclaimable space.',
      'List idle worktrees.',
      'Flag active processes.',
      'Skip locked worktrees.',
      'Include cache sizes.',
      'Summarize any warnings.',
      'Post the report in this thread.',
    ].join('\n'),
    proposal: { thread_id: 'thread', proposed_at: '2026-12-16T04:43:00Z', revision, content_hash: String(revision) },
  } as ListedSchedule
}
