import { describe, expect, it } from 'bun:test'
import {
  activitySubtitleMode,
  compactPendingBadge,
  compactRecap,
  rowAttentionCue,
  shouldShowThreadPeek,
  WIDE_SIDEBAR_PX,
} from './threadRowCue.ts'

const recap = (
  outcome: 'completed' | 'waiting' | 'failed' | 'stopped',
  extra: { files_changed?: number; duration_ms?: number } = {},
) => ({
  turn_id: 'turn-1',
  outcome,
  at: '2026-12-28T03:00:00Z',
  ...extra,
})

describe('compactRecap', () => {
  it('drops redundant Done prefix when file counts are present', () => {
    expect(compactRecap(recap('completed', { files_changed: 0, duration_ms: 125_000 }))).toEqual({
      text: 'No edits · 2m 05s',
      compact: 'No edits',
      tone: 'done',
    })
    expect(compactRecap(recap('completed', { files_changed: 1, duration_ms: 9_000 }))).toEqual({
      text: '1 file · 9s',
      compact: '1 file',
      tone: 'done',
    })
    expect(compactRecap(recap('completed', { files_changed: 3 }))).toEqual({
      text: '3 files',
      compact: '3 files',
      tone: 'done',
    })
  })

  it('keeps Done when only duration or neither field is known', () => {
    expect(compactRecap(recap('completed', { duration_ms: 42_000 }))).toEqual({
      text: 'Done · 42s',
      compact: '42s',
      tone: 'done',
    })
    expect(compactRecap(recap('completed'))).toEqual({
      text: 'Done',
      compact: 'Done',
      tone: 'done',
    })
  })

  it('preserves semantic tones for failed, waiting, and stopped outcomes', () => {
    expect(compactRecap(recap('failed', { files_changed: 2, duration_ms: 42_000 }))).toEqual({
      text: 'Failed · 2 files · 42s',
      compact: 'Failed',
      tone: 'failed',
    })
    expect(compactRecap(recap('waiting', { files_changed: 1 }))).toEqual({
      text: 'Waiting on you · 1 file',
      compact: 'Waiting',
      tone: 'warning',
    })
    expect(compactRecap(recap('stopped', { files_changed: 0 }))).toEqual({
      text: 'Stopped · No edits',
      compact: 'Stopped',
      tone: 'muted',
    })
  })
})

describe('compactPendingBadge', () => {
  it('shortens verbose approval and question badges for narrow 28px rows', () => {
    expect(compactPendingBadge('Pending approval')).toBe('Approve')
    expect(compactPendingBadge('Needs input')).toBe('Reply')
    expect(compactPendingBadge('Pending')).toBe('Pending')
  })
})

describe('rowAttentionCue', () => {
  it('picks one cue in urgency order: badge > snoozed > recap > compare', () => {
    const r = recap('completed', { files_changed: 0, duration_ms: 125_000 })
    expect(
      rowAttentionCue({
        badge: 'Pending approval',
        snoozed: true,
        wakeText: '2h',
        recap: r,
        recapLine: 'Done · No file changes · 2m 05s',
        compareLabel: 'Claude 4.6',
      }),
    ).toEqual({
      kind: 'badge',
      text: 'Pending approval',
      compact: 'Approve',
      full: 'Pending approval',
      tone: 'warning',
    })

    expect(
      rowAttentionCue({
        badge: null,
        snoozed: true,
        wakeText: '2h',
        recap: r,
        recapLine: 'Done · No file changes · 2m 05s',
        compareLabel: 'Claude 4.6',
      }),
    ).toEqual({
      kind: 'snoozed',
      text: 'Snoozed 2h',
      compact: '2h',
      full: 'Snoozed 2h',
      tone: 'muted',
    })

    expect(
      rowAttentionCue({
        badge: null,
        snoozed: false,
        recap: r,
        recapLine: 'Done · No file changes · 2m 05s',
        compareLabel: 'Claude 4.6',
      }),
    ).toEqual({
      kind: 'recap',
      text: 'No edits · 2m 05s',
      compact: 'No edits',
      full: 'Done · No file changes · 2m 05s',
      tone: 'done',
    })

    expect(
      rowAttentionCue({
        badge: null,
        snoozed: false,
        recap: null,
        recapLine: null,
        compareLabel: 'Claude 4.6',
      }),
    ).toEqual({
      kind: 'compare',
      text: 'Claude 4.6',
      compact: 'Claude 4.6',
      full: 'Claude 4.6',
      tone: 'muted',
    })

    expect(
      rowAttentionCue({
        badge: null,
        snoozed: false,
        recap: null,
        recapLine: null,
      }),
    ).toBeNull()
  })
})

describe('activitySubtitleMode', () => {
  it('swaps cue and project in narrow sidebars and shows both when wide', () => {
    expect(WIDE_SIDEBAR_PX).toBe(320)
    expect(activitySubtitleMode({ hasCue: false, revealing: false, wide: false })).toBe('project')
    expect(activitySubtitleMode({ hasCue: true, revealing: false, wide: false })).toBe('cue')
    expect(activitySubtitleMode({ hasCue: true, revealing: true, wide: false })).toBe('project')
    expect(activitySubtitleMode({ hasCue: true, revealing: false, wide: true })).toBe('both')
    expect(activitySubtitleMode({ hasCue: true, revealing: true, wide: true })).toBe('both')
  })
})

describe('shouldShowThreadPeek', () => {
  const plain = {
    title: 'Fix typo',
    swapped: false,
    fullStatus: null,
    hasWorktree: false,
    hasMachine: false,
    hasDraft: false,
    tagCount: 0,
    hasCompare: false,
    mentionCount: 0,
  }

  it('stays silent on short plain idle rows', () => {
    expect(shouldShowThreadPeek(plain)).toBe(false)
  })

  it('opens when a row has hidden, swapped, or long context', () => {
    expect(shouldShowThreadPeek({ ...plain, title: 'Revamp order complaint flow for EGP' })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, swapped: true })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, fullStatus: 'Done · No file changes · 2m 05s' })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, hasWorktree: true })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, hasMachine: true })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, hasDraft: true })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, tagCount: 1 })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, hasCompare: true })).toBe(true)
    expect(shouldShowThreadPeek({ ...plain, mentionCount: 1 })).toBe(true)
  })
})
