// Compact status cues and subtitle layout rules for desktop sidebar thread rows.
// Keeps Line 1 clear for the title in Activity View, avoids repeating the status
// glyph's meaning ("Done · "), and switches cleanly between narrow cross-reveal
// and wide side-by-side layouts.
import { formatDuration } from '../../../../packages/koko-client/src/pullRequests.ts'
import type { TurnRecap } from '../../../../packages/koko-client/src/types.ts'

/** Sidebar width at which Activity View Line 2 fits both project and status cue together. */
export const WIDE_SIDEBAR_PX = 320

/** Titles past this length likely truncate at default 256 px width, warranting the peek popover. */
export const PEEK_TITLE_LENGTH_HINT = 22

export type CueTone = 'done' | 'warning' | 'failed' | 'muted'

export interface RowAttentionCue {
  kind: 'badge' | 'snoozed' | 'recap' | 'compare'
  /** Concise form for Activity View Line 2 and wide Project View rows. */
  text: string
  /** Shortest form for narrow 28 px Project View rows. */
  compact: string
  /** Full lossless sentence for Smart Peek and accessible descriptions. */
  full: string
  tone: CueTone
}

export type ActivitySubtitleMode = 'project' | 'cue' | 'both'

function fileCountText(files: number | undefined): string | null {
  if (files === undefined) return null
  return files === 0 ? 'No edits' : files === 1 ? '1 file' : `${files} files`
}

/**
 * Compact turn recap for desktop sidebar rows.
 * Completed turns drop the redundant "Done · " prefix when file count is known
 * because the unread envelope glyph already states completion.
 */
export function compactRecap(recap: TurnRecap): { text: string; compact: string; tone: CueTone } {
  const files = fileCountText(recap.files_changed)
  const duration = recap.duration_ms !== undefined ? formatDuration(recap.duration_ms) : null

  switch (recap.outcome) {
    case 'completed': {
      if (files) {
        return {
          text: duration ? `${files} · ${duration}` : files,
          compact: files,
          tone: 'done',
        }
      }
      if (duration) {
        return { text: `Done · ${duration}`, compact: duration, tone: 'done' }
      }
      return { text: 'Done', compact: 'Done', tone: 'done' }
    }
    case 'waiting': {
      const parts = ['Waiting on you', files, duration].filter(Boolean) as string[]
      return { text: parts.join(' · '), compact: 'Waiting', tone: 'warning' }
    }
    case 'failed': {
      const parts = ['Failed', files, duration].filter(Boolean) as string[]
      return { text: parts.join(' · '), compact: 'Failed', tone: 'failed' }
    }
    case 'stopped': {
      const parts = ['Stopped', files, duration].filter(Boolean) as string[]
      return { text: parts.join(' · '), compact: 'Stopped', tone: 'muted' }
    }
  }
}

/** Shortest pending label for narrow 28 px Project View rows. */
export function compactPendingBadge(badge: string): string {
  if (badge === 'Pending approval') return 'Approve'
  if (badge === 'Needs input') return 'Reply'
  return badge
}

/**
 * Picks at most one quiet status cue for a thread row in strict urgency order:
 * pending request > snoozed > turn recap > compare label.
 */
export function rowAttentionCue(input: {
  badge: string | null
  snoozed: boolean
  wakeText?: string
  recap?: TurnRecap | null
  recapLine: string | null
  compareLabel?: string
}): RowAttentionCue | null {
  if (input.badge) {
    return {
      kind: 'badge',
      text: input.badge,
      compact: compactPendingBadge(input.badge),
      full: input.badge,
      tone: 'warning',
    }
  }
  if (input.snoozed && input.wakeText) {
    const label = `Snoozed ${input.wakeText}`
    const compact = input.wakeText.startsWith('until ') ? input.wakeText.slice(6) : input.wakeText
    return {
      kind: 'snoozed',
      text: label,
      compact,
      full: label,
      tone: 'muted',
    }
  }
  if (input.recapLine && input.recap) {
    const brief = compactRecap(input.recap)
    return {
      kind: 'recap',
      text: brief.text,
      compact: brief.compact,
      full: input.recapLine,
      tone: brief.tone,
    }
  }
  if (input.compareLabel) {
    return {
      kind: 'compare',
      text: input.compareLabel,
      compact: input.compareLabel,
      full: input.compareLabel,
      tone: 'muted',
    }
  }
  return null
}

/**
 * Decides what Activity View Line 2 displays:
 * - No cue: always project + metadata.
 * - Wide sidebar (>= 300 px): project left and cue right together.
 * - Narrow sidebar while hovering or keyboard-focused: cross-reveal project + metadata.
 * - Narrow sidebar at rest: favicon + status cue.
 */
export function activitySubtitleMode(input: {
  hasCue: boolean
  revealing: boolean
  wide: boolean
}): ActivitySubtitleMode {
  if (!input.hasCue) return 'project'
  if (input.wide) return 'both'
  return input.revealing ? 'project' : 'cue'
}

/** Whether hovering or focusing this row has hidden or secondary detail worth peeking. */
export function shouldShowThreadPeek(input: {
  title: string
  swapped: boolean
  fullStatus: string | null
  hasWorktree: boolean
  hasMachine: boolean
  hasDraft: boolean
  tagCount: number
  hasCompare: boolean
  mentionCount: number
}): boolean {
  return (
    input.swapped ||
    !!input.fullStatus ||
    input.hasWorktree ||
    input.hasMachine ||
    input.hasDraft ||
    input.tagCount > 0 ||
    input.hasCompare ||
    input.mentionCount > 0 ||
    input.title.length > PEEK_TITLE_LENGTH_HINT
  )
}
