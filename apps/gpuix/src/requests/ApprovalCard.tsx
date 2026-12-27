// Every tool approval and consent request (command, file edit, plan, connector, computer use, note or task change,
// permissions) as Direction B's option list: header, what is asked, numbered rows, hint line.
import { useEffect, useState } from 'react'
import type { ApprovalRequest, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { useApp } from '../state.ts'
import { ICONS } from '../icons.tsx'
import { cancelTurn, chooseRow, handleCardKey, sendDecline } from './actions.ts'
import { CancelLink, CardShell, GLYPHS, HintText, Hints, Kbd, NoteField, OptionList, OptionRow, RequestHeader, WellFor } from './Card.tsx'
import { answerFloorMs, approvalCard, forwardsDeclineReason } from './model.ts'
import { forgetCardUi, patchCardUi, useCardUi } from './ui.ts'
import { isPrimaryNotAltGr } from '../platform/keys.ts'
import { usePalForThread } from '../pals/store.ts'
import { approvalAskKey, approvalAskSpoken, approvalBusySpoken, approvalHighlightSpoken, offerApprovalAsk, offerApprovalBusy, offerApprovalError, offerApprovalExpanded, offerApprovalHighlight, offerApprovalNote, silenceApprovalSpoken, syncApprovalHighlight } from './approvalSpoken.ts'
import { useApprovalSpoken } from './useApprovalSpoken.ts'

/** The thread's folder as the chip shows it: relative to the home folder, tail only when long. */
export function folderLabel(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined
  const home = process.env.HOME
  const rel = home && cwd.startsWith(`${home}/`) ? cwd.slice(home.length + 1) : cwd
  return rel.length > 30 ? `…${rel.slice(-29)}` : rel
}

export function ApprovalCard({ threadId, approval, count }: { threadId: ThreadId; approval: ApprovalRequest; count: number }) {
  const provider = useApp((s) => s.open.thread?.provider.kind)
  const cwd = useApp((s) => s.open.thread?.cwd)
  const pal = usePalForThread(threadId)
  const card = approvalCard(approval, provider, undefined, pal?.profile.name)
  const ui = useCardUi(approval.id)
  const [note, setNote] = useState('')
  useEffect(() => () => forgetCardUi(approval.id), [approval.id])
  // Inside the answer floor clicks and keys do nothing, and the hint says the card is about to take answers.
  const floor = answerFloorMs(approval)
  const [answerable, setAnswerable] = useState(floor === 0)
  useEffect(() => {
    if (floor === 0) return setAnswerable(true)
    setAnswerable(false)
    const timer = setTimeout(() => setAnswerable(true), floor)
    return () => clearTimeout(timer)
  }, [approval.id, floor])
  if (!card) return null
  const rows = card.rows
  const last = rows.length - 1
  const sending = ui.sending !== null
  const highlight = Math.min(ui.highlight, last)
  // The file or diff well already shows the path; a folder chip beside it only repeats it.
  const chip = card.chip ?? (card.well?.kind !== 'file' && card.well?.kind !== 'diff' && folderLabel(cwd) ? { label: folderLabel(cwd)! } : undefined)
  const spoken = useApprovalSpoken(approval.id)
  const askKey = approvalAskKey(card, count, answerable, chip?.label)
  const askLine = approvalAskSpoken(card, count, answerable, chip?.label)
  const floorKey = approvalAskKey(card, count, false, chip?.label)
  const sendingRow = ui.sending
  const highlightLine = approvalHighlightSpoken(card, highlight)
  useEffect(() => {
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
    // Arrows still move the rows after a failure, so moves speak there; sending and the note own the line.
    if (sendingRow === null && !ui.note) offerApprovalHighlight(approval.id, highlight, highlightLine)
    else syncApprovalHighlight(approval.id, highlight)
    // The well toggle works in every phase, so its feedback speaks in every phase.
    offerApprovalExpanded(approval.id, ui.expanded)
    // The card model is rebuilt each render; its spoken key and lines are the stable inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.id, askKey, askLine, floorKey, answerable, sendingRow, ui.error, ui.note, ui.expanded, highlight, highlightLine])
  const toggle = () => patchCardUi(approval.id, { expanded: !ui.expanded })
  const back = () => patchCardUi(approval.id, { note: false })
  return (
    <CardShell testId="approval-panel" onKey={(e) => (isPrimaryNotAltGr(e.modifiers) && e.key === 'e' ? (toggle(), true) : !answerable ? true : handleCardKey(approval, threadId, e.key ?? ''))}>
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
              highlighted={highlight === i && (!sending || ui.sending === i)} dim={sending && ui.sending !== i}
              sending={ui.sending === i} sendingLive={false} disabled={sending || !answerable}
              onClick={() => { if (!answerable) return; patchCardUi(approval.id, { highlight: i }); if (!open) chooseRow(approval, i, false) }}
            >
              {open && <NoteField agent={card.agent} value={note} onChange={setNote} onSend={() => sendDecline(approval, threadId, note, true)} onBack={back} />}
            </OptionRow>
          )
        })}
      </OptionList>
      <Hints
        error={ui.error}
        left={sending ? <HintText>Sending your choice…</HintText> : !answerable ? <HintText>You can answer in a moment…</HintText> : ui.note
          // A harness that drops a deny's reason gets the note as the next message (`sendDecline`): say so before it goes.
          ? <><Kbd keys={['↵']} /><HintText>{forwardsDeclineReason(approval, provider) ? 'to send your note' : 'to send it as your next message'}</HintText><HintText>·</HintText><Kbd keys={['esc']} /><HintText>to go back</HintText></>
          : <><Kbd keys={['↑', '↓']} /><HintText>to move</HintText><HintText>·</HintText><Kbd keys={['1']} /><HintText>–</HintText><Kbd keys={[String(rows.length)]} /><HintText>or</HintText><Kbd keys={['↵']} /><HintText>to choose</HintText></>}
        right={sending || ui.note ? undefined : <CancelLink onClick={() => { silenceApprovalSpoken(approval.id); cancelTurn(threadId, false) }} />}
      />
    </CardShell>
  )
}
