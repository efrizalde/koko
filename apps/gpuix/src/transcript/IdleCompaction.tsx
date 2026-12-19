// Koko's compaction of an idle thread (issue #295): the context-refresh row's look (`Rotation.tsx`), a wavy-rule
// event row (`WavyLine.tsx`) with the label between the waves. It says "Compacting…" with a shimmer while the turn runs, then settles in
// place ("Compacted while you were away · 14:58") with a chevron that opens a small card: sizes before and after,
// how early it ran, what it means for the next message, and a way to the setting. It stands for the whole turn:
// the `/compact` message and the harness's own compaction notices are folded into it by the shared projection.
import { memo } from 'react'
import { IDLE_COMPACTION_COPY, idleCompactionMeta, idleCompactionRowLabel } from '../../../../packages/koko-client/src/compaction.ts'
import type { IdleCompactionBlock } from '../../../../packages/koko-client/src/transcript.ts'
import { Button } from '../kit/Button.tsx'
import { Collapse } from '../motion/kit.tsx'
import { TicketTop, useTicketBody, useWaveArrival, WAVE_LABEL_HEIGHT, WAVE_ROW_GAP, WavyLine } from './WavyLine.tsx'
import { Label, useTheme } from '../ui.tsx'
import { clockTime } from './clock.ts'
import { Chevron, muted, Para } from './kit.tsx'
import { Shimmer, SwapOnChange, useFresh } from './motion.tsx'
import { useRowState } from './store.ts'

const LABEL = { size: 12, lineHeight: 16 }
const BODY = { size: 13, lineHeight: 19.5 }

function openCompactionSettings() {
  void import('../settings/SettingsScreen.tsx').then((m) => m.openSettings({ tab: 'agents', section: 'compaction' }))
}

export const IdleCompactionRow = memo(function IdleCompactionRow({ block }: { block: IdleCompactionBlock }) {
  const t = useTheme()
  const ticket = useTicketBody()
  // Decided once on mount: only a row that just arrived plays its entrance.
  const fresh = useFresh(block.at)
  const [open, setOpen] = useRowState(`idle-compaction:${block.id}`, false)
  const arrival = useWaveArrival(fresh)
  const pending = !block.finishedAt
  const label = idleCompactionRowLabel(block, clockTime(block.finishedAt ?? block.at))
  const toggle = () => { if (!pending) setOpen(!open) }
  return (
    <div testId={`idle-compaction-${block.turnId}`} style={{ display: 'flex', flexDirection: 'column', paddingTop: WAVE_ROW_GAP, paddingBottom: WAVE_ROW_GAP }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 12, height: WAVE_LABEL_HEIGHT }}>
        <TicketTop open={open && !pending} />
        <WavyLine side="left" transform={arrival?.left} />
        <div paintTransform={arrival?.label} style={{ display: 'flex', alignItems: 'center', flexShrink: 1, minWidth: 0 }}>
          <div
            testId={`idle-compaction-toggle-${block.turnId}`}
            role="button"
            tabIndex={pending ? -1 : 0}
            aria-label={label}
            aria-expanded={open}
            onClick={toggle}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }}
            style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 7, minWidth: 0, cursor: pending ? 'default' : 'pointer', ...(pending ? {} : { hover: { backgroundColor: t.hover } }) }}
          >
            <SwapOnChange kind="state" active={pending ? 'pending' : 'settled'} style={{ justifyContent: 'flex-start', flexShrink: 1, minWidth: 0 }} innerStyle={{ minWidth: 0 }}>
              {pending
                ? <Shimmer text={label} color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight} />
                : <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight} truncate style={{ hover: { color: t.text } }}>{label}</Label>}
            </SwapOnChange>
            {!pending && <Chevron open={open} size={12} color={muted(t, 0.7)} />}
          </div>
        </div>
        <WavyLine side="right" transform={arrival?.right} />
      </div>
      <Collapse open={open && !pending} testId={`idle-compaction-panel-${block.turnId}`}>
        <div testId={`idle-compaction-card-${block.turnId}`} style={ticket}>
          <Label color={t.text} size={12} lineHeight={16} weight={500}>{block.failed ? IDLE_COMPACTION_COPY.failedTitle : IDLE_COMPACTION_COPY.title}</Label>
          <Para color={muted(t)} size={11.5} lineHeight={16} style={{ marginTop: 2 }}>{idleCompactionMeta(block)}</Para>
          <Para color={t.text} size={BODY.size} lineHeight={BODY.lineHeight} selectable style={{ marginTop: 8 }}>{block.failed ? IDLE_COMPACTION_COPY.failedBody : IDLE_COMPACTION_COPY.body}</Para>
          <div style={{ display: 'flex', marginTop: 10 }}>
            <Button variant="ghost" size="sm" testId="idle-compaction-settings" onClick={openCompactionSettings}>{IDLE_COMPACTION_COPY.settings}</Button>
          </div>
        </div>
      </Collapse>
    </div>
  )
})
