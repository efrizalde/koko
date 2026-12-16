import { useEffect, useRef, useState } from 'react'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import type { ScheduleDraft } from '../../../../packages/koko-client/src/types.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { sendToThread } from '../composer/store.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { getNav } from '../nav/store.ts'
import { presetOf } from '../schedules/format.ts'
import { listKey, type ListedSchedule } from '../schedules/homes.ts'
import { timingFor, useMinute, WhenCard } from '../schedules/ScheduleEditor.tsx'
import { approveSchedule, deleteSchedule, holderClient, openSchedule, refreshSchedules, saveSchedule, scheduleState } from '../schedules/store.ts'
import { relativeTime } from '../shared/lib/format.ts'
import { getFocusedPaneId, useApp, usePaneAccess } from '../state.ts'
import { reportError } from '../transcript/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { CardShell, ExpandLink, Hints, HintText, Kbd, OptionList, OptionRow, RequestBody, RequestHeader, StatusRow, useExpandShortcut, Well } from './Card.tsx'
import { choices, facts, type InlineEdits, proposalDraft, reviewedHash, reviewKey, scheduleKey } from './scheduleProposal.ts'
import { focusCard } from './ui.ts'

type Mode = 'review' | 'edit' | 'ask' | 'note'
type Preview = { times: string[]; error?: string | null }
type Props = { schedule: ListedSchedule; collapsed: boolean; onHide: () => void }

export function ScheduleCard(props: Props) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [edits, setEdits] = useState<InlineEdits>({})
  const lock = useRef(false)
  const s = props.schedule
  async function decide(action: 'approve' | 'reject', draft?: ScheduleDraft, note?: string) {
    if (lock.current) return
    lock.current = true
    setError('')
    setBusy(action === 'reject' ? 'Rejecting…' : draft ? 'Saving and approving…' : 'Approving…')
    try {
      const key = listKey(s.holder, s.id)
      reviewedHash(s, scheduleState().schedules[key])
      if (action === 'reject') {
        if (!await deleteSchedule(key)) throw new Error('Could not reject the proposal. Try again.')
        if (note) void sendToThread(s.proposal!.thread_id, { parts: [{ type: 'text', text: note }] }, 'queue')
          .catch(e => reportError('Unable to send your note. Send it again as a message', e))
      } else {
        const saved = draft ? await saveSchedule(s, draft) : s
        const hash = reviewedHash(saved, scheduleState().schedules[listKey(saved.holder, saved.id)])
        if (!await approveSchedule(saved, hash)) throw new Error('Approval failed. Check the latest proposal and try again.')
      }
    } catch (e) {
      const problem = describeProblem(e, { action: action === 'reject' ? 'reject the schedule' : 'approve the schedule' })
      setError(problem.title + ' Review the latest proposal and try again.')
      void refreshSchedules(s.holder)
    } finally {
      lock.current = false
      setBusy('')
    }
  }
  return <ScheduleReview key={reviewKey(s)} {...props} edits={edits} setEdits={setEdits} error={error} busy={busy} decide={decide} />
}

export function ScheduleReview({ schedule: s, onHide, collapsed, error, busy, decide, preview, edits, setEdits, at }: Props & {
  edits: InlineEdits; setEdits: (value: InlineEdits) => void; at?: Date
  error: string; busy: string; preview?: Preview
  decide: (action: 'approve' | 'reject', draft?: ScheduleDraft, note?: string) => void
}) {
  const t = useTheme()
  const pane = usePaneAccess()
  const tick = useMinute()
  const now = at ?? tick
  const p = s.proposal!
  const [mode, setMode] = useState<Mode>('review')
  // Reset choices on revision, retaining only fields the reader typed. Execution settings
  // always come from the revision on screen.
  const draft = proposalDraft(s, edits)
  function patch(value: InlineEdits) {
    setEdits({ ...edits, ...value })
  }
  const [note, setNote] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [index, setIndex] = useState(0)
  const [result, setResult] = useState<Preview | null>(null)
  const editing = mode === 'edit'
  const shown = editing ? draft : s
  const { timing, time_zone } = shown
  useEffect(() => {
    if (preview) return
    let live = true
    setResult(null)
    const timer = setTimeout(async () => {
      try {
        const value = await holderClient(s.holder).call('schedules.preview', { timing, time_zone, count: 1 })
        if (live) setResult(value)
      } catch { if (live) setResult({ times: [], error: 'Next run unavailable' }) }
    }, timing.kind === 'cron' ? 200 : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [s.holder, timing, time_zone, preview, now])
  const times = preview ?? result
  const home = s.holder ? machineHub().set.displayName(s.holder) : 'This computer'
  const info = facts(shown, times?.times[0], now, home)
  const toggle = () => setExpanded(v => !v)
  const focused = useApp(() => getFocusedPaneId() === pane.id)
  useExpandShortcut(focused && !collapsed && !editing && !busy, toggle)
  const rows = editing ? ['Save and approve', 'Cancel'] : choices
  function change(next: Mode) {
    setMode(next)
    setIndex(0)
    if (next === 'note') setIndex(3)
    else if (next === 'ask') focusThreadComposer(pane.id)
    else queueMicrotask(focusCard)
  }
  function choose(i: number) {
    if (busy) return
    if (editing) {
      if (i === 1) change('review')
      else if (times?.times.length && !times.error) decide('approve', draft)
    } else if (i === 0) decide('approve')
    else if (i === 1) change('edit')
    else if (i === 2) change('ask')
    else decide('reject', undefined, note.trim())
  }
  if (busy) return <CardShell testId="schedule-busy" stealFocus={false}><StatusRow label={busy} /></CardShell>
  return <CardShell testId="schedule-card" stealFocus={false} onKey={({ key }) => {
    const action = scheduleKey(key ?? '', index, rows.length)
    if (!action || kitOverlayOpen() || getNav().paletteOpen) return false
    if (action.move !== undefined) setIndex(action.move)
    else if (action.choose !== undefined) choose(action.choose)
    else if (editing) choose(1)
    else if (mode !== 'review') change('review')
    else onHide()
    return true
  }}>
    <RequestHeader glyph={N.schedules} title="Schedule proposal" meta={p.revision > 1 ? `Revised (rev ${p.revision}) · ${relativeTime(p.proposed_at, now.getTime())}` : undefined} chip={info.elevated ? { label: info.permission } : undefined} />
    <RequestBody style={{ gap: 4, marginTop: 4 }}>
      {!editing && <Label color={t.text} weight={600} truncate>{s.name}</Label>}
      <Label color={t.textSecondary} size={13}>{info.when}</Label>
      {editing && <Button variant="ghost" size="sm" onClick={() => { openSchedule(listKey(s.holder, s.id)); goPage('schedules') }}>More options</Button>}
      {(!editing || info.next) && <Label color={t.textSecondary} size={12}>{info.next || times?.error || (times ? 'No upcoming run' : 'Checking next run…')}</Label>}
      <Label color={t.textSecondary} size={12}>{info.how + (info.elevated ? '' : ' · ' + info.permission)}</Label>
      {editing ? <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 310, overflowY: 'scroll', padding: 14 }}>
        <TextField label="Name" value={draft.name} onChange={name => patch({ name })} />
        <WhenCard compact preset={presetOf(timing)} timing={timing} preview={times} timingError={times?.error ?? null}
          onPreset={preset => patch({ timing: timingFor(preset, timing) })}
          onTiming={timing => patch({ timing })} />
        <TextArea label="Prompt" value={draft.prompt} minRows={3} maxRows={3} onChange={prompt => patch({ prompt })} />
      </div> : <Well>
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(expanded ? { maxHeight: 180, overflowY: 'scroll' } : { maxHeight: 72, overflow: 'hidden' }) }}>
          <text style={{ fontSize: 13, lineHeight: 18, color: t.text, userSelect: 'text', ...(!expanded ? { lineClamp: 4 } : {}) }}>{s.prompt}</text>
        </div>
        <ExpandLink testId={expanded ? 'schedule-less' : 'schedule-expand'} expanded={expanded} label="Show full prompt" onClick={toggle} />
      </Well>}
      <Label color={t.textSecondary} size={12}>{mode === 'ask' ? 'Tell the agent what to change so it can revise this proposal.' : p.revision > 1 ? 'Your earlier approval no longer applies. This revision needs approval again.' : 'Won’t run until you approve.'}</Label>
    </RequestBody>
    <OptionList label="Schedule actions">
      {rows.map((label, i) => <OptionRow key={label} n={i + 1} label={[{ text: label }]} highlighted={index === i}
        disabled={editing && !i && (!times?.times.length || !!times.error)} testId={`schedule-choice-${i}`} onClick={() => choose(i)} />)}
    </OptionList>
    {!editing && mode === 'note' && <TextField autoFocus label="Tell the agent why" placeholder="Optional reason for rejecting" value={note} onChange={setNote}
      interceptKeys={['enter', 'escape']} onKeyDown={e => {
        if (e.key === 'enter') { e.preventDefault(); choose(3) }
        if (e.key === 'escape') { e.preventDefault(); setNote(''); change('review') }
      }} />}
    <Hints error={error} left={<><Kbd keys={['↑', '↓']} /><HintText>move</HintText><Kbd keys={['1', '–', String(rows.length)]} /><HintText>or</HintText><Kbd keys={['↵']} /><HintText>choose</HintText></>}
      right={!editing && mode !== 'note' && <Button variant="ghost" size="sm" onClick={() => change('note')}>Tell the agent why</Button>} />
  </CardShell>
}
