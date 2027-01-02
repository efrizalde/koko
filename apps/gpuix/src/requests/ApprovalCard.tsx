// Every tool approval and consent request (command, file edit, plan, connector, computer use, note or task change,
// permissions) as Direction B's option list: header, what is asked, numbered rows, hint line.
import { useEffect, useRef, useState } from 'react'
import type { ApprovalRequest, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { useApp } from '../state.ts'
import { ICONS } from '../icons.tsx'
import { cancelApprovalTurn, chooseRow, handleCardKey, sendDecline, threadProvider } from './actions.ts'
import { CancelLink, CardShell, GLYPHS, HintText, Hints, Kbd, NoteField, OptionList, OptionRow, RequestHeader, WellFor, wellExpandable } from './Card.tsx'
import { answerFloorMs, approvalCard, forwardsDeclineReason } from './model.ts'
import { claimCardAnswerFloor, patchCardUi, retainCardUi, useCardUi } from './ui.ts'
import { isPrimaryNotAltGr } from '../platform/keys.ts'
import { usePalForThread } from '../pals/store.ts'
import { approvalAskKey, approvalAskSpoken, approvalBusySpoken, approvalHighlightSpoken, offerApprovalAsk, offerApprovalBusy, offerApprovalError, offerApprovalExpanded, offerApprovalHighlight, offerApprovalNote, syncApprovalExpanded, syncApprovalHighlight } from './approvalSpoken.ts'
import { useApprovalSpoken } from './useApprovalSpoken.ts'

/** The thread's folder as the chip shows it: relative to the home folder, tail only when long. */
export function folderLabel(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined
  const home = process.env.HOME
  const rel = home && cwd.startsWith(`${home}/`) ? cwd.slice(home.length + 1) : cwd
  return rel.length > 30 ? `…${rel.slice(-29)}` : rel
}

export function ApprovalCard({ threadId, approval, count }: { threadId: ThreadId; approval: ApprovalRequest; count: number }) {
  const provider = useApp(s => s.open.thread?.id === threadId ? s.open.thread.provider.kind : threadProvider(threadId))
  const cwd = useApp((s) => s.open.thread?.cwd)
  const pal = usePalForThread(threadId)
  const card = approvalCard(approval, provider, undefined, pal?.profile.name)
  const ui = useCardUi(approval.id)
  // A remount offers no stale highlight or well line: the first render syncs both, later moves speak.
  const mounted = useRef<string | null>(null)
  // The one retain API: releasing the sole pane preserves the phase for a return to this approval.
  useEffect(() => retainCardUi(approval.id), [approval.id])
  // Inside the answer floor clicks and keys do nothing, and the hint says the card is about to take answers.
  // The deadline is shared card state: returning after switching away keeps the elapsed time, so the floor
  // neither restarts nor repeats its ask.
  const floor = answerFloorMs(approval)
  const [floorLifted, setFloorLifted] = useState<{ id: string; answerable: boolean }>({ id: approval.id, answerable: floor === 0 })
  const answerable = floor === 0 || (ui.answerableAt !== null && ui.answerableAt <= Date.now()) || (floorLifted.id === approval.id && floorLifted.answerable)
  useEffect(() => {
    const remaining = claimCardAnswerFloor(approval.id, floor)
    if (remaining === 0) return setFloorLifted({ id: approval.id, answerable: true })
    setFloorLifted({ id: approval.id, answerable: false })
    const timer = setTimeout(() => setFloorLifted({ id: approval.id, answerable: true }), remaining)
    return () => clearTimeout(timer)
  }, [approval.id, floor])
  if (!card) return null
  const rows = card.rows
  const last = rows.length - 1
  const sending = ui.sending !== null
  const cancelling = ui.cancelling || ui.cancelled
  const highlight = Math.min(ui.highlight, last)
  // The file or diff well already shows the path; a folder chip beside it only repeats it.
  const chip = card.chip ?? (card.well?.kind !== 'file' && card.well?.kind !== 'diff' && folderLabel(cwd) ? { label: folderLabel(cwd)! } : undefined)
  const spoken = useApprovalSpoken(approval.id)
  const askKey = approvalAskKey(card, count, answerable, chip?.label)
  const askLine = approvalAskSpoken(card, count, answerable, chip?.label)
  const floorKey = approvalAskKey(card, count, false, chip?.label)
  const sendingRow = ui.sending
  const expandable = wellExpandable(card.well)
  const highlightLine = approvalHighlightSpoken(card, highlight)
  useEffect(() => {
    const first = mounted.current !== approval.id
    mounted.current = approval.id
    if (!cancelling) {
      if (sendingRow !== null) {
        offerApprovalBusy(approval.id, sendingRow, approvalBusySpoken(card, sendingRow))
      } else if (ui.error) {
        offerApprovalError(approval.id, ui.error)
      } else if (ui.note) {
        offerApprovalNote(approval.id, true, `Tell ${card.agent} what to do instead. Return ${forwardsDeclineReason(approval, provider) ? 'to send your note' : 'to send it as your next message'}. Escape to go back.`)
      } else {
        const closed = offerApprovalNote(approval.id, false, '')
        // The answer floor lifting is one short line only when its full ask delivered; otherwise the full ask speaks.
        offerApprovalAsk(approval.id, askKey, askLine, closed, answerable && !closed ? { key: floorKey, ready: 'You can answer now.' } : undefined)
      }
    }
    // Arrows still move the rows after a failure, so moves speak there; sending, the note, a cancel, and a remount own the line.
    if (first || cancelling || sendingRow !== null || ui.note) syncApprovalHighlight(approval.id, highlight)
    else offerApprovalHighlight(approval.id, highlight, highlightLine)
    // The browsable well stays expandable while cancelling, silently: the cancel lock silences speech, not reading.
    // A well that does not clamp has nothing to expand, so it never speaks a showing line.
    if (first || cancelling || !expandable) syncApprovalExpanded(approval.id, ui.expanded)
    else offerApprovalExpanded(approval.id, ui.expanded, card.well?.kind === 'plan')
    // The card model is rebuilt each render; its spoken key and lines are the stable inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.id, askKey, askLine, floorKey, answerable, sendingRow, cancelling, ui.error, ui.note, ui.expanded, expandable, highlight, highlightLine])
  const toggle = () => { if (expandable) patchCardUi(approval.id, { expanded: !ui.expanded }) }
  const back = () => { if (!cancelling) patchCardUi(approval.id, { note: false }) }
  return (
    <CardShell testId="approval-panel" onKey={(e) => (isPrimaryNotAltGr(e.modifiers) && e.key === 'e' ? (expandable ? (toggle(), true) : false) : !answerable ? true : handleCardKey(approval, threadId, e.key ?? ''))}>
      <div testId="approval-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <RequestHeader glyph={GLYPHS[card.glyph]} title={card.title} chip={chip} chipGlyph={card.chip ? undefined : ICONS.folder} badge={count > 1 ? `1 of ${count}` : undefined} meta={card.meta} />
      <WellFor well={card.well} expanded={ui.expanded} onToggle={toggle} />
      <OptionList label={card.title}>
        {rows.map((row, i) => {
          const declining = row.action.kind === 'decline'
          const open = declining && ui.note
          return (
            <OptionRow
              key={row.id} n={i + 1} label={row.label} description={row.description} testId={`approval-row-${i + 1}`}
              highlighted={highlight === i && (!sending || ui.sending === i)} dim={cancelling || (sending && ui.sending !== i)} enterHint={answerable && !cancelling && !sending}
              sending={ui.sending === i} sendingLive={false} disabled={sending || cancelling || !answerable}
              onClick={() => { if (!answerable || cancelling) return; patchCardUi(approval.id, { highlight: i }); if (!open) chooseRow(approval, i, false) }}
            >
              {open && <NoteField agent={card.agent} value={ui.noteText} onChange={(noteText) => patchCardUi(approval.id, { noteText })} disabled={cancelling || sending} onSend={() => sendDecline(approval, threadId, ui.noteText, true)} onBack={back} />}
            </OptionRow>
          )
        })}
      </OptionList>
      <Hints
        error={ui.error}
        left={cancelling ? <HintText>Cancelling turn…</HintText> : sending ? <HintText>Sending your choice…</HintText> : !answerable ? <HintText>You can answer in a moment…</HintText> : ui.note
          // A harness that drops a deny's reason gets the note as the next message (`sendDecline`): say so before it goes.
          ? <><Kbd keys={['↵']} /><HintText>{forwardsDeclineReason(approval, provider) ? 'to send your note' : 'to send it as your next message'}</HintText><HintText>·</HintText><Kbd keys={['esc']} /><HintText>to go back</HintText></>
          : <><Kbd keys={['↑', '↓']} /><HintText>to move</HintText><HintText>·</HintText><Kbd keys={['1']} /><HintText>–</HintText><Kbd keys={[String(rows.length)]} /><HintText>or</HintText><Kbd keys={['↵']} /><HintText>to choose</HintText></>}
        right={sending || cancelling || ui.note ? undefined : <CancelLink onClick={() => void cancelApprovalTurn(approval, threadId, false)} />}
      />
    </CardShell>
  )
}
