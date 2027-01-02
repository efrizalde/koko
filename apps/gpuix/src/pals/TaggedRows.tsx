import { useState } from 'react'
import type { ActivePalConsultation } from '../../../../packages/koko-client/src/types.ts'
import { stopPalConsultations } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { openThreadInMain } from '../nav/history.ts'
import { toastProblem } from '../problems/toast.ts'
import { getFocusedPaneId, getState, setPane } from '../state.ts'
import { expandRequest } from '../requests/collapse.ts'
import { Shimmer } from '../transcript/motion.tsx'
import { requestPinJump } from '../transcript/pinJump.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { consultationLabel } from './activityPhrases.ts'

export function TaggedRows({ groups, compact, machineId }: { machineId?: string; groups: ReadonlyMap<string, ActivePalConsultation[]>; compact?: boolean }) {
  return <>{Array.from(groups, ([id, rows]) => (
    <div key={id} style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, minWidth: 0 }}>
      {rows.map((row, i) => <TaggedRow key={row.consultation_id} row={row} machineId={machineId} first={i === 0} compact={compact} />)}
    </div>
  ))}</>
}

function TaggedRow({ row, first, compact, machineId }: { machineId?: string; row: ActivePalConsultation; first: boolean; compact?: boolean }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const [stopping, setStopping] = useState(false)
  const title = row.title || 'Untitled thread'
  const activity = row.pending_request === 'question' ? 'Waiting for your answer' : row.pending_request ? 'Needs approval' : row.queued ? 'Queued' : consultationLabel(row.tool)
  const jump = () => {
    openThreadInMain(row.thread_id, machineId)
    if (getState().selectedId === row.thread_id && getState().selectedMachineId === machineId) {
      if (row.pending_request_id) {
        expandRequest(row.pending_request_id)
        setPane(getFocusedPaneId(), { selectedRequestId: row.pending_request_id })
      }
      requestPinJump(getFocusedPaneId(), row.thread_id, { message_id: row.source_message_id, seq: row.source_seq })
    }
  }
  const stop = async () => {
    setStopping(true)
    try {
      await stopPalConsultations(row.thread_id, row.consultation_id, machineId)
    } catch (error) {
      toastProblem(error, { action: 'stop the tagged reply' })
    } finally {
      setStopping(false)
    }
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, gap: 6 }}>
      <div
        testId={`pal-tag-open:${row.consultation_id}`}
        role="button" tabIndex={0} aria-label={`Open tagged reply in ${title}, ${activity}`}
        onClick={jump}
        onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') jump() }}
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
        style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0, padding: 6, borderRadius: 8, cursor: 'pointer', backgroundColor: hover ? ink(t, 0.07) : 'transparent' }}
      >
        {first && <Label size={12} weight={600} color={hover ? t.link : t.text} truncate>{title}</Label>}
        <SwapOnChange active={activity} style={{ minWidth: 0, overflow: 'hidden', justifyContent: 'flex-start' }}>
          {row.queued || row.pending_request ? <Label size={12} color={t.textSecondary}>{activity}</Label>
            : <Shimmer size={12} lineHeight={16} text={activity} color={t.textSecondary} />}
        </SwapOnChange>
      </div>
      {!row.finished && !compact && <Button size="sm" variant="ghost" disabled={stopping} testId={`pal-tag-stop:${row.consultation_id}`} onClick={() => void stop()}>
        {stopping ? 'Stopping…' : 'Stop'}
      </Button>}
    </div>
  )
}
