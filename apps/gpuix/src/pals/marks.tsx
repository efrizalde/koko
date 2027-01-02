// A Pal's one mark (`palMark`): read from its threads' live state (waiting on an approval or a question, running, unread) and
// the Pal's own status. Each mark owns a silhouette, as a thread row's `StatusGlyph` does.
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { pendingBadge } from '../../../../packages/koko-client/src/threadAttention.ts'
import { palMark, palThreads, PAL_MARK_LABEL, type PalMark } from '../../../../packages/koko-client/src/pals.ts'
import { glyph, Icon } from '../icons.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { muted, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { useApp } from '../state.ts'
import { useMachineConsultations, usePalMachine } from './store.ts'
import { useTheme } from '../ui.tsx'

const PAUSED = glyph('pause')

/** Whether any of these threads waits, works or sits unread, read live from the thread and nav stores. */
function useThreadFlags(ids: readonly string[]) {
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
  return {
    waiting: (threadState & 2) !== 0 || (navState & 4) !== 0,
    working: (threadState & 1) !== 0 || (navState & 2) !== 0,
    unread: (navState & 1) !== 0,
  }
}

/** The mark a Pal's row shows now. */
export function usePalMark(pal: Pal): PalMark {
  const flags = useThreadFlags(palThreads(pal))
  const rows = useMachineConsultations(usePalMachine(pal))
  const tagged = rows.some(row => row.pal_id === pal.id)
  const waiting = rows.some(row => row.pal_id === pal.id && row.pending_request)
  flags.waiting ||= waiting
  flags.working ||= tagged
  const unread = flags.unread || (pal.status === 'active' && !!pal.heartbeat?.message)
  return palMark({ status: pal.status, attention: pal.attention, ...flags, unread })
}

/**
 * The one mark a folded Pals section shows for every Pal inside it: the same priority a row uses, so waiting beats a
 * problem, work and unread. Paused stays out. It is a choice the reader made, not something asking for them.
 */
export function usePalsMark(pals: readonly Pal[]): PalMark {
  const flags = useThreadFlags(pals.flatMap((pal) => palThreads(pal)))
  const rows = useMachineConsultations(usePalMachine(pals[0]))
  const tagged = rows.some(row => pals.some(pal => pal.id === row.pal_id && pal.status === 'active'))
  const waiting = rows.some(row => row.pending_request && pals.some(pal => pal.id === row.pal_id && pal.status === 'active'))
  flags.waiting ||= waiting
  flags.working ||= tagged
  const attention = pals.find((pal) => pal.attention?.reason === 'blocked')?.attention ?? pals.find((pal) => pal.attention)?.attention
  const unread = flags.unread || pals.some((pal) => pal.status === 'active' && !!pal.heartbeat?.message)
  const mark = palMark({
    status: pals.some((pal) => pal.status === 'error') ? 'error' : 'active',
    attention,
    ...flags,
    unread,
  })
  return mark === 'paused' ? 'none' : mark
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

/** The folded section's summary glyph. Never icon-only: its words ride a tooltip, as a thread row's status glyph does. */
export function PalSectionMark({ mark }: { mark: PalMark }) {
  if (mark === 'none') return null
  return (
    <Tip label={PAL_MARK_LABEL[mark]} side="bottom" size={15}>
      <div testId="pals-collapsed-mark" aria-label={PAL_MARK_LABEL[mark]} style={{ display: 'flex', width: 15, height: 15, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <PalMarkGlyph mark={mark} />
      </div>
    </Tip>
  )
}
