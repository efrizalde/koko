// A Pal's one mark (`palMark`): read from its threads' live state (waiting on an approval or a question, running, unread) and
// the Pal's own status. Each mark owns a silhouette, as a thread row's `StatusGlyph` does.
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { pendingBadge } from '../../../../packages/koko-client/src/threadAttention.ts'
import { palMark, palThreads, PAL_MARK_LABEL, type PalMark } from '../../../../packages/koko-client/src/pals.ts'
import { glyph, Icon } from '../icons.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { muted } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'

const PAUSED = glyph('pause')

/** The mark a Pal's row shows now. */
export function usePalMark(pal: Pal): PalMark {
  const ids = palThreads(pal)
  const key = ids.join(',')
  const threadState = useApp((s) => {
    let waiting = false
    let working = false
    for (const thread of s.threads) {
      if (!key.includes(thread.id) || !ids.includes(thread.id)) continue
      if (thread.status === 'awaiting-approval') waiting = true
      if (thread.status === 'running') working = true
    }
    return (waiting ? 2 : 0) | (working ? 1 : 0)
  })
  const navState = useNav((s) => {
    let waiting = false
    let working = false
    let unread = false
    for (const id of ids) {
      if (pendingBadge('idle', s.pending[id])) waiting = true
      if (s.activity[id] === 'working') working = true
      if (s.unread[id]) unread = true
    }
    return (waiting ? 4 : 0) | (working ? 2 : 0) | (unread ? 1 : 0)
  })
  return palMark({
    status: pal.status,
    attention: pal.attention,
    waiting: (threadState & 2) !== 0 || (navState & 4) !== 0,
    working: (threadState & 1) !== 0 || (navState & 2) !== 0,
    unread: (navState & 1) !== 0,
  })
}

/**
 * The marks of several Pals at once, in the order given. Pass an empty list while the section is open:
 * the selectors then read nothing, so an open section pays no aggregate cost.
 */
export function usePalMarks(pals: readonly Pal[]): PalMark[] {
  const threadKey = useApp((s) => {
    if (!pals.length) return ''
    const statusById = new Map(s.threads.map((thread) => [thread.id, thread.status]))
    return pals.map((pal) => {
      let flags = 0
      for (const id of palThreads(pal)) {
        if (statusById.get(id) === 'awaiting-approval') flags |= 2
        if (statusById.get(id) === 'running') flags |= 1
      }
      return flags
    }).join(',')
  })
  const navKey = useNav((s) => {
    if (!pals.length) return ''
    return pals.map((pal) => {
      let flags = 0
      for (const id of palThreads(pal)) {
        if (pendingBadge('idle', s.pending[id])) flags |= 4
        if (s.activity[id] === 'working') flags |= 2
        if (s.unread[id]) flags |= 1
      }
      return flags
    }).join(',')
  })
  const threadFlags = threadKey ? threadKey.split(',').map(Number) : []
  const navFlags = navKey ? navKey.split(',').map(Number) : []
  return pals.map((pal, i) => palMark({
    status: pal.status,
    attention: pal.attention,
    waiting: ((threadFlags[i] ?? 0) & 2) !== 0 || ((navFlags[i] ?? 0) & 4) !== 0,
    working: ((threadFlags[i] ?? 0) & 1) !== 0 || ((navFlags[i] ?? 0) & 2) !== 0,
    unread: ((navFlags[i] ?? 0) & 1) !== 0,
  }))
}

/** One hidden state and how many Pals carry it, for a folded section header. */
export interface PalMarkSummary {
  mark: Exclude<PalMark, 'paused' | 'none'>
  count: number
}

const SUMMARY_ORDER: PalMarkSummary['mark'][] = ['waiting', 'error', 'working', 'unread']

/**
 * Fold many Pal marks into the header summary, in the same priority a single row uses.
 * Paused stays out: it is a state the reader set, not work claiming attention, and a folded
 * header that always shows it would train the reader to ignore the marks that do claim it.
 */
export function summarizePalMarks(marks: readonly PalMark[]): PalMarkSummary[] {
  return SUMMARY_ORDER
    .map((mark) => ({ mark, count: marks.filter((each) => each === mark).length }))
    .filter((entry) => entry.count > 0)
}

/** The summary in words, for the folded toggle's accessible name: "1 waiting for you, 2 unread". */
export function palMarkSummaryLabel(summary: readonly PalMarkSummary[]): string {
  return summary.map(({ mark, count }) => {
    if (mark === 'waiting') return `${count} waiting for you`
    if (mark === 'error') return count === 1 ? '1 needs attention' : `${count} need attention`
    if (mark === 'working') return `${count} working`
    return `${count} unread`
  }).join(', ')
}

/**
 * The folded header's marks: each hidden state's own glyph, with its count beside it past one.
 * Passive, inside the section toggle, so the fold keeps one control and the glyphs add no second action.
 */
export function PalMarkSummaryRow({ summary }: { summary: readonly PalMarkSummary[] }) {
  const t = useTheme()
  if (!summary.length) return null
  return (
    <div testId="pals-section-summary" style={{ display: 'flex', alignItems: 'center', gap: 2, marginLeft: 2, pointerEvents: 'none' }}>
      {summary.map(({ mark, count }) => (
        <div key={mark} style={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <PalMarkGlyph mark={mark} />
          {count > 1 ? <Label color={muted(t, 0.72)} size={11} weight={600} style={{ pointerEvents: 'none' }}>{String(count)}</Label> : null}
        </div>
      ))}
    </div>
  )
}

/** amber-600 / dark:amber-300/90, as a waiting thread row. */
const amber = (dark: boolean) => (dark ? 'rgba(255, 210, 48, 0.9)' : '#e17100')

/** The glyph for a mark, 15px wide; nothing for `none`. */
export function PalMarkGlyph({ mark }: { mark: PalMark }) {
  const t = useTheme()
  if (mark === 'none') return null
  const glyphNode =
    mark === 'waiting' ? <Icon source={N.statusPending} size={13} color={amber(t.variant === 'dark')} />
    : mark === 'error' ? <Icon source={N.statusFailed} size={13} color={t.red} />
    : mark === 'working' ? <WorkingGlyph size={13} />
    : mark === 'unread' ? <Icon source={N.statusUnread} size={13} color={t.link} />
    : <Icon source={PAUSED} size={12} color={muted(t, 0.6)} />
  return <div aria-label={PAL_MARK_LABEL[mark]} style={{ display: 'flex', width: 15, height: 15, alignItems: 'center', justifyContent: 'center', flexShrink: 0, pointerEvents: 'none' }}>{glyphNode}</div>
}
