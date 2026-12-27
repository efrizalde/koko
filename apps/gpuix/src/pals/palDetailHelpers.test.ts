import { describe, expect, test } from 'bun:test'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ApprovalRequest, Pal, Thread } from '../../../../packages/koko-client/src/types.ts'
import type { ListedSchedule } from '../schedules/homes.ts'
import {
  extractPalApprovals,
  formatActivityTime,
  formatRelativeAgo,
  formatStudioDate,
  groupActivityThreads,
  matchPalSchedules,
} from './palDetailHelpers.ts'

const NOW = new Date('2026-12-20T17:30:00Z')

function thread(id: string, status: Thread['status'], updatedAt: string): Thread {
  return {
    id,
    title: `Task ${id}`,
    status,
    created_at: updatedAt,
    updated_at: updatedAt,
    provider: { kind: 'claude-code' },
  } as unknown as Thread
}

describe('palDetailHelpers', () => {
  test('formats studio dates and relative ages cleanly', () => {
    expect(formatStudioDate('2026-12-20T09:00:00Z')).toBe('12.20.26')
    expect(formatStudioDate(null)).toBe('—')
    expect(formatRelativeAgo('2026-12-20T17:29:40Z', NOW)).toBe('Just now')
    expect(formatRelativeAgo('2026-12-20T17:15:00Z', NOW)).toBe('15m ago')
    expect(formatRelativeAgo('2026-12-20T13:30:00Z', NOW)).toBe('4h ago')
    expect(formatRelativeAgo('2026-12-18T17:30:00Z', NOW)).toBe('2d ago')
    expect(formatActivityTime('2026-12-20T17:17:00Z', NOW).length).toBeGreaterThan(0)
  })

  test('groups background threads into Active now, Today, Yesterday, and Earlier', () => {
    const buckets = groupActivityThreads(
      [
        thread('old', 'idle', '2026-12-15T10:00:00Z'),
        thread('yest', 'idle', '2026-12-19T14:00:00Z'),
        thread('today', 'idle', '2026-12-20T11:00:00Z'),
        thread('run', 'running', '2026-12-20T17:00:00Z'),
        thread('wait', 'awaiting-approval', '2026-12-20T17:20:00Z'),
      ],
      NOW,
    )
    expect(buckets.map((b) => b.id)).toEqual(['active', 'today', 'yesterday', 'earlier'])
    expect(buckets[0]!.items.map((t) => t.id)).toEqual(['wait', 'run'])
    expect(buckets[1]!.items.map((t) => t.id)).toEqual(['today'])
    expect(buckets[2]!.items.map((t) => t.id)).toEqual(['yest'])
    expect(buckets[3]!.items.map((t) => t.id)).toEqual(['old'])
  })

  test('extracts pending and historical approvals newest-first with categories', () => {
    const pending: ApprovalRequest[] = [
      {
        id: 'app-1',
        thread_id: 't-riri',
        turn_id: 'turn-1',
        tool_name: 'koko_computer_act',
        input: { app: 'Figma' },
        summary: 'Click Export button in Figma',
        suggestions: [],
        created_at: '2026-12-20T17:28:00Z',
      },
    ]
    const blocks: Block[] = [
      {
        kind: 'approval',
        id: 'b-1',
        turnId: 'turn-1',
        at: '2026-12-20T17:28:00Z',
        seq: 10,
        approval: pending[0]!,
        decision: null,
      },
      {
        kind: 'approval',
        id: 'b-2',
        turnId: 'turn-0',
        at: '2026-12-20T13:00:00Z',
        seq: 5,
        approval: {
          id: 'app-2',
          thread_id: 't-riri',
          turn_id: 'turn-0',
          tool_name: 'web_fetch',
          input: { url: 'https://github.com/efrizalde/koko' },
          summary: 'Fetch release assets from GitHub',
          suggestions: [],
          created_at: '2026-12-20T13:00:00Z',
        },
        decision: { decision: 'allow_once' },
      },
      {
        kind: 'approval',
        id: 'b-3',
        turnId: 'turn-0',
        at: '2026-12-19T12:00:00Z',
        seq: 3,
        approval: {
          id: 'app-3',
          thread_id: 't-riri',
          turn_id: 'turn-0',
          tool_name: 'Bash',
          input: { command: 'rm -rf dist' },
          summary: 'bash: rm -rf dist',
          suggestions: [],
          created_at: '2026-12-19T12:00:00Z',
        },
        decision: { decision: 'deny' },
      },
    ]

    const list = extractPalApprovals(pending, blocks)
    expect(list.map((i) => ({ id: i.id, cat: i.category, outcome: i.outcomeLabel, pending: i.pending }))).toEqual([
      { id: 'app-1', cat: 'computer', outcome: 'Waiting for approval', pending: true },
      { id: 'app-2', cat: 'web', outcome: 'Allowed once', pending: false },
      { id: 'app-3', cat: 'command', outcome: 'Denied', pending: false },
    ])
  })

  test('matches schedules belonging to a Pal canonical or side thread', () => {
    const pal = {
      id: 'riri',
      canonical_thread_id: 't-riri',
      thread_ids: ['t-riri', 't-riri-2'],
    } as unknown as Pal
    const schedules = [
      { id: 's1', name: 'Digest', thread_id: 't-riri', holder: '' },
      { id: 's2', name: 'Other', thread_id: 't-other', holder: '' },
      { id: 's3', name: 'Side', thread_id: 't-riri-2', holder: '' },
    ] as unknown as ListedSchedule[]
    expect(matchPalSchedules(schedules, pal).map((s) => s.id)).toEqual(['s1', 's3'])
  })
})
