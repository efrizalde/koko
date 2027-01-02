import { useWindowSize } from '@gpuix/react'
import { useEffect, useId, useState } from 'react'
import { findModel } from '../../../../packages/koko-client/src/models.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import type { ScheduleDraft } from '../../../../packages/koko-client/src/types.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { useMachineLists } from '../composer/machineTarget.ts'
import { ModelPicker } from '../composer/ModelPicker.tsx'
import { PermissionPicker } from '../composer/PermissionPicker.tsx'
import { loadCatalog, sendToThread, useComposer } from '../composer/store.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { RADIUS, SPACE } from '../kit/controls.ts'
import { Button } from '../kit/Button.tsx'
import { withAlpha } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { getNav } from '../nav/store.ts'
import { Tip } from '../nav/overlay.tsx'
import { PERMISSION_WORDS, presetOf } from '../schedules/format.ts'
import { timingFor, onceAt, wallTime } from '../schedules/proposalTiming.ts'
import { listKey, type ListedSchedule } from '../schedules/homes.ts'
import { MenuChip, useMinute, WhenCard } from '../schedules/ScheduleEditor.tsx'
import { approveSchedule, deleteSchedule, holderClient, openSchedule, refreshSchedules, saveSchedule, scheduleState } from '../schedules/store.ts'
import { relativeTime } from '../shared/lib/format.ts'
import { getFocusedPaneId, useApp, usePaneAccess } from '../state.ts'
import { reportError } from '../transcript/store.ts'
import { T } from '../transcript/glyphs.ts'
import { RG } from './glyphs.ts'
import { Label, ProviderMark } from '../ui.tsx'
import { CardShell, HideRequestControl, Hints, HintText, Kbd, StatusRow, useCardTokens, useExpandShortcut, Well } from './Card.tsx'
import { agentLabel, permissionLabels, approvalHint, choices, editOrder, reviewOrder, facts, type InlineEdits, proposalDraft, retainedEdits, reviewedHash, reviewKey, scheduleKey, threadPolicies, validZone } from './scheduleProposal.ts'
import { focusCard } from './ui.ts'
import { beginScheduleDecision, endScheduleDecision, offerScheduleAsk, offerScheduleFailure, useScheduleBusy, useScheduleSpoken } from './scheduleProposalSpoken.ts'
import { A } from '../motion/actionGlyphs.ts'

type Mode = 'review' | 'edit' | 'ask' | 'note'
type Preview = { times: string[]; error?: string | null }
type Props = { schedule: ListedSchedule; collapsed: boolean; onHide: () => void }

export function ScheduleCard(props: Props) {
  const [error, setError] = useState('')
  const paneOwner = useId()
  const [savedEdits, remember] = useState<{ key: string; edits: InlineEdits }>({ key: '', edits: {} })
  const s = props.schedule
  const revision = reviewKey(s)
  const spokenKey = JSON.stringify([s.holder, s.id])
  const { busy, spoken: busySpoken } = useScheduleBusy(spokenKey, paneOwner)
  const spoken = useScheduleSpoken(spokenKey, !props.collapsed, paneOwner)
  const home = s.holder ? machineHub().set.displayName(s.holder) : 'This computer'
  const info = facts(s, undefined, new Date(), home)
  const hint = approvalHint(s.proposal!)
  const askLine = ['Schedule proposal', s.proposal!.revision > 1 ? `Revision ${s.proposal!.revision}` : '', s.name, info.when, info.where, info.permission, hint.endsWith('.') ? hint.slice(0, -1) : hint, 'Choices: ' + choices.join(', ')].filter(Boolean).join('. ') + '.'
  useEffect(() => { if (!props.collapsed && !busy) offerScheduleAsk(spokenKey, revision, askLine) }, [spokenKey, revision, askLine, props.collapsed, busy])
  const edits = savedEdits.key === revision ? savedEdits.edits : retainedEdits(savedEdits.edits)
  async function decide(action: 'approve' | 'reject', draft?: ScheduleDraft, note?: string) {
    const token = beginScheduleDecision(spokenKey, action === 'reject' ? 'Rejecting…' : draft ? 'Saving and approving…' : 'Approving…', paneOwner)
    if (!token) return
    setError('')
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
      const line = problem.title + ' Review the latest proposal and try again.'
      setError(line)
      offerScheduleFailure(spokenKey, line)
      void refreshSchedules(s.holder)
    } finally {
      endScheduleDecision(spokenKey, token)
    }
  }
  return <>
    <div testId="schedule-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <ScheduleReview key={revision} {...props} edits={edits} setEdits={value => remember({ key: revision, edits: value })} error={error} busy={busy} busySpoken={busySpoken} decide={decide} />
  </>
}

export function ScheduleReview({ schedule: s, onHide, collapsed, error, busy, busySpoken = true, decide, preview, edits, setEdits, at }: Props & { busySpoken?: boolean
  edits: InlineEdits; setEdits: (value: InlineEdits) => void; at?: Date
  error: string; busy: string; preview?: Preview
  decide: (action: 'approve' | 'reject', draft?: ScheduleDraft, note?: string) => void
}) {
  const { t, c } = useCardTokens()
  const [width, setWidth] = useState(650)
  const { height } = useWindowSize({ intervalMs: 300 })
  // Leave room for the action bar, chat input and window controls when the pane is short.
  const bodyHeight = Math.max(175, height - 318)
  const [navigating, setNavigating] = useState(false)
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
  const [lineCount, setLineCount] = useState(() => s.prompt.split('\n').length)
  const hidden = Math.max(0, lineCount - 4)
  const [index, setIndex] = useState(0)
  const [result, setResult] = useState<{ key: string; value: Preview } | null>(null)
  const editing = mode === 'edit'
  const order = editing ? editOrder : reviewOrder
  const shown = editing ? draft : s
  const [wall, setWall] = useState<{ date: string; time: string }>()
  const [promptFocus, setPromptFocus] = useState(false)
  const { timing, time_zone } = shown
  const zoneValid = validZone(time_zone)
  const zone = zoneValid ? time_zone : ''
  const parts = editing && timing.kind === 'once' ? wall ?? wallTime(timing.at, zone) : undefined
  const dateError = !wall || !zoneValid || onceAt(wall.date, wall.time, zone) ? ''
    : /^\d{4}-\d{2}-\d{2}$/.test(wall.date) ? 'Check the date or choose another time in this zone.' : 'Enter a date as YYYY-MM-DD.'
  function editOnce(date: string, time: string, newZone = time_zone) {
    setWall({ date, time })
    const at = validZone(newZone) && onceAt(date, time, newZone)
    patch(at ? { time_zone: newZone, timing: { kind: 'once', at } } : { time_zone: newZone })
  }
  const timingKey = JSON.stringify([s.holder, timing, time_zone])
  useEffect(() => {
    if (preview || !zoneValid || dateError) return
    let live = true
    const timer = setTimeout(async () => {
      try {
        const value = await holderClient(s.holder).call('schedules.preview', { timing, time_zone, count: 1 })
        if (live) setResult({ key: timingKey, value })
      } catch { if (live) setResult({ key: timingKey, value: { times: [], error: 'Next run unavailable' } }) }
    }, editing ? 200 : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [s.holder, timing, time_zone, preview, now, editing, zoneValid, timingKey, dateError])
  const times = dateError || !zoneValid ? null : preview ?? (result?.key === timingKey ? result.value : null)
  const home = s.holder ? machineHub().set.displayName(s.holder) : 'This computer'
  const info = facts(shown, times?.times[0], now, home)
  const toggle = () => setExpanded(v => !v)
  const focused = useApp(() => getFocusedPaneId() === pane.id)
  useExpandShortcut(focused && !collapsed && (editing || hidden > 0) && !busy, toggle)
  const rows = editing ? ['Save and approve', 'Cancel'] : choices
  function change(next: Mode) {
    setNavigating(false)
    setNote('')
    setWall(undefined)
    setPromptFocus(false)
    setMode(next)
    setIndex(next === 'note' ? 3 : 0)
    if (next === 'ask') focusThreadComposer(pane.id)
    else if (next !== 'note') queueMicrotask(focusCard)
  }
  function choose(i: number) {
    if (busy) return
    if (editing) {
      if (i === 1) change('review')
      else if (!disabled) decide('approve', draft)
    } else if (i === 0) decide('approve')
    else if (i === 1) change('edit')
    else if (i === 2) change('ask')
    else decide('reject', undefined, mode === 'note' ? note.trim() : undefined)
  }
  const age = relativeTime(p.proposed_at, now.getTime())
  const heading = editing ? 'Edit schedule' : 'Schedule proposal'
  const subtitle = p.revision > 1
    ? `${heading} · Revision ${p.revision} · ${age === 'now' ? 'just now' : age + ' ago'}`
    : p.approved_hash ? heading : width < 400 ? approvalHint(p) : heading + ' · ' + approvalHint(p)
  const nextRun = info.next || times?.error || (times ? 'No upcoming run' : 'Checking next run…')
  const disabled = editing && (!!dateError || !zoneValid || !draft.prompt.trim() || !times?.times.length || !!times.error)
  if (busy) return <CardShell testId="schedule-busy" stealFocus={false}><StatusRow label={busy} live={busySpoken} /></CardShell>
  return <CardShell testId="schedule-card" stealFocus={false} onWidth={setWidth}
    onPointerDown={() => setNavigating(false)} onFocusChange={active => { if (!active) setNavigating(false) }}
    onKey={({ key }) => {
      const action = scheduleKey(key ?? '', index, order)
      if (!action || kitOverlayOpen() || getNav().paletteOpen) return false
      if (action.move !== undefined) {
        setNavigating(true)
        setIndex(action.move)
      } else if (action.choose !== undefined) choose(action.choose)
      else if (editing) choose(1)
      else if (mode !== 'review') change('review')
      else onHide()
      return true
    }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.lg }}>
        {editing && <Tip label={nextRun}>
          <div style={{ display: 'flex', flexDirection: 'column', width: 40, alignItems: 'center', borderRadius: RADIUS.md, borderWidth: 1, borderColor: t.cardEdge, overflow: 'hidden' }}>
            {info.day ? <>
              <div style={{ display: 'flex', width: '100%', justifyContent: 'center', backgroundColor: c.chip.selBg }}>
                <Label color={c.accentFg} size={11} lineHeight={17} weight={600}>{info.month?.toLocaleUpperCase()}</Label>
              </div>
              <Label color={t.text} size={21} lineHeight={30} weight={600}>{info.day}</Label>
            </> : <Icon source={N.schedules} size={22} color={t.textSecondary} style={{ marginTop: SPACE.lg, marginBottom: SPACE.lg }} />}
          </div>
        </Tip>}
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, gap: SPACE.xxs }}>
          <Label color={t.textSecondary} size={12} lineHeight={17}>{subtitle}</Label>
          {editing
            ? <TextField testId="schedule-name" label="Name" placeholder="Schedule name" value={draft.name} onChange={name => patch({ name })} />
            : <Tip label={s.name} rootStyle={{ minWidth: 0 }}>
                <div style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}>
                  <Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{s.name}</Label>
                </div>
              </Tip>}
        </div>
        {editing && <Tip label="More options in Schedules" size={28}>
          <IconButton icon={A.scheduleMoreOptions} label="More options" onClick={() => { openSchedule(listKey(s.holder, s.id)); goPage('schedules') }} />
        </Tip>}
        <HideRequestControl onHide={onHide} />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: editing ? SPACE.lg : SPACE.sm, minWidth: 0, maxHeight: bodyHeight, overflowY: 'scroll' }}>
        {editing ? <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md, flexShrink: 0, padding: SPACE.xxs }}>
          <WhenCard preset={presetOf(timing)} timing={timing} preview={times}
            panel={{ once: parts && { ...parts, set: editOnce }, zoneField:
              <TextField width={width < 480 ? 142 : 176} label="Time zone" testId="schedule-zone" value={time_zone} invalid={!zoneValid}
                leading={<Icon source={N.globe} size={14} color={t.iconSecondary} />} placeholder="Computer time zone"
                onChange={value => parts ? editOnce(parts.date, parts.time, value) : patch({ time_zone: value })} /> }}
            timingError={dateError || (!zoneValid ? 'Enter a time zone such as Asia/Jakarta.' : times?.error ?? null)}
            onPreset={preset => {
              setWall(undefined)
              patch({ timing: timingFor(preset, timing, zone) })
            }}
            onTiming={timing => patch({ timing })} />
          {zoneValid && !dateError && (!times || info.next) && <Label color={t.textSecondary} size={13} lineHeight={18}>{nextRun}</Label>}
        </div> : <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.md, flexShrink: 0 }}>
          <Icon source={RG.clock} color={t.iconSecondary} size={16} />
          <div testId="schedule-time" style={{ display: 'flex', flexDirection: 'column', gap: SPACE.xxs, minWidth: 0, flexGrow: 1, flexBasis: 0 }}>
            <Label color={t.text} weight={600} size={14} lineHeight={20}>{info.when}</Label>
            <Label color={t.textSecondary} size={13} lineHeight={18}>{nextRun}</Label>
          </div>
        </div>}

        <RunSettings stack={width < 400} schedule={s} draft={shown} info={info} home={home} patch={editing ? patch : undefined} />

        <Well style={{ marginTop: 0, paddingLeft: SPACE.lg, paddingRight: SPACE.lg, flexShrink: 0, ...(editing ? { backgroundColor: t.surface, borderWidth: 1, borderColor: promptFocus ? c.focus : t.cardEdge } : {}) }}>
          {(editing || hidden > 0) && <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.sm, marginBottom: SPACE.xs, height: 24 }}>
            <Icon source={editing ? N.pencil : T.note} size={14} color={t.textSecondary} />
            <Label color={t.textSecondary} size={12} weight={500}>Prompt</Label>
            <div style={{ flexGrow: 1 }} />
            <Tip label={expanded ? 'Show less' : 'Show full prompt'} shortcut={['⌘', 'E']}>
              <div style={{ display: 'flex' }}>
                <Button variant="ghost" size="sm" icon={expanded ? N.chevronDown : T.expand}
                  testId={expanded ? 'schedule-less' : 'schedule-expand'} onClick={toggle}>
                  {expanded ? 'Show less' : editing ? 'Expand' : `Show ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`}
                </Button>
              </div>
            </Tip>
          </div>}
          {editing
            ? <TextArea startAtTop testId="schedule-prompt" bare placeholder="What should the agent do each time?" label="Prompt" value={draft.prompt}
                onFocus={() => setPromptFocus(true)} onBlur={() => setPromptFocus(false)} minRows={4} maxRows={expanded ? 10 : 4} onChange={prompt => patch({ prompt })} />
            : <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, maxHeight: expanded ? 190 : 76, overflowY: expanded ? 'scroll' : 'hidden' }}>
                <div onLayout={e => { if (e.height) setLineCount(Math.round(e.height / 19)) }} style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, minWidth: 0 }}>
                  <text style={{ fontSize: 13, lineHeight: 19, color: t.text, userSelect: 'text' }}>{s.prompt}</text>
                </div>
              </div>}
        </Well>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md, borderTopWidth: 1, borderColor: t.cardEdge, paddingTop: SPACE.md }}>
        {mode === 'note' ? <TextField autoFocus testId="schedule-reason" label="Tell the agent why" placeholder="Reason for rejecting (optional)" value={note} onChange={setNote}
          interceptKeys={['enter', 'escape']} onKeyDown={e => {
            if (e.key === 'enter') { e.preventDefault(); choose(3) }
            if (e.key === 'escape') { e.preventDefault(); change('review') }
          }} /> : mode === 'ask' ? <Label color={t.textSecondary} size={13} lineHeight={18}>Tell the agent what to change in your message below.</Label>
            : p.approved_hash ? <Label color={t.warning} size={13} lineHeight={18}>{approvalHint(p)}</Label> : null}
        <div role="group" aria-label="Schedule actions" style={{ display: 'flex', alignItems: 'center', gap: SPACE.sm }}>
          {order.map(i => {
            const label = rows[i]!
            const glyph = editing ? [N.check, T.close][i] : [N.check, N.pencil, T.chatBubble, T.close][i]
            const tip = editing ? label : ['Approve and enable this schedule', 'Edit this proposal here', 'Ask the agent to revise this schedule', 'Reject and delete this proposal'][i]!
            const iconOnly = !editing && width < 380 && (i === 1 || i === 2)
            return <div key={label} style={{ display: 'flex', ...(i === order[0] ? { flexGrow: 1 } : {}) }}>
              <Tip label={tip} shortcut={[String(i + 1)]}>
                <div style={{ display: 'flex', borderRadius: RADIUS.md, ...(navigating && index === i ? { outlineColor: c.focus, outlineWidth: 2 } : {}) }}>
                  <Button variant={i === 0 ? 'primary' : i === 3 || editing ? 'ghost' : 'secondary'} icon={width < 520 || editing ? glyph : undefined} kbd={width >= 520 && !editing ? String(i + 1) : undefined} danger={i === 3}
                    label={label} disabled={i === 0 && disabled} size={width < 480 ? 'sm' : 'md'}
                    testId={`schedule-choice-${i}`} onClick={() => choose(i)}>{iconOnly ? undefined : width < 436 && i === 2 ? 'Ask' : label}</Button>
                </div>
              </Tip>
              {i === 3 && <Tip label={mode === 'note' ? 'Cancel note' : 'Add a note to the agent before rejecting'} size={width < 480 ? 24 : 28}>
                <IconButton icon={T.note} label={mode === 'note' ? 'Cancel note' : 'Add rejection note'} testId="schedule-note"
                  active={mode === 'note'} size={width < 480 ? 'sm' : 'md'} onClick={() => change(mode === 'note' ? 'review' : 'note')} />
              </Tip>}
            </div>
          })}
        </div>
      </div>
    </div>
    <Hints error={error} right={mode === 'note'
      ? <><Kbd keys={['↵']} /><HintText>reject with note</HintText></>
      : <><Kbd keys={['←', '→']} /><HintText>move</HintText><Kbd keys={['↵']} /><HintText>choose</HintText></>}
      left={(editing || hidden > 0) && <><Kbd keys={['⌘', 'E']} /><HintText>{expanded ? 'collapse' : 'expand'}</HintText></>} />
  </CardShell>
}

function FactPair({ stacked, left, right }: { stacked: boolean; left: React.ReactNode; right: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: stacked ? 'column' : 'row', gap: SPACE.lg }}>
    {[left, right].map((field, i) =>
      <div key={i} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(!stacked && { flexBasis: 0, flexGrow: i === 0 ? 54 : 46 }) }}>{field}</div>)}
  </div>
}

function Setting({ stack, label, icon, provider, value, tip, chip, danger, control }: {
  stack: boolean; label: string; icon?: string; provider?: string; value: string; tip: string; chip?: boolean; danger?: boolean
  control?: (trigger: (open: boolean) => React.ReactNode) => React.ReactNode
}) {
  const { t, c } = useCardTokens()
  const color = danger ? c.danger : chip ? c.accentFg : t.text
  const content = <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.md, minWidth: 0, flexGrow: 1, flexShrink: 1 }}>
    {provider ? <ProviderMark kind={provider} size={16} /> : <Icon source={icon} size={16} color={chip ? color : t.iconSecondary} />}
    <div style={chip ? { backgroundColor: withAlpha(color, 0.13), borderRadius: RADIUS.xs, paddingLeft: SPACE.sm, paddingRight: SPACE.sm } : { minWidth: 0, flexShrink: 1 }}>
      <Label size={13} lineHeight={18} weight={chip ? 600 : 500} color={color} truncate={!!control}>{value}</Label>
    </div>
  </div>
  return <Tip label={tip} rootStyle={{ flexDirection: 'column', alignItems: 'stretch', minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: stack ? 'row' : 'column', gap: SPACE.xs, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', ...(stack && { width: 92 }) }}>
        <Label color={t.textSecondary} size={12} lineHeight={16}>{label}</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {control ? control(open =>
          <PickerChip open={open} square label={label + ', ' + value} truncate style={{ width: '100%', paddingLeft: SPACE.md }}>{content}</PickerChip>
        ) : content}
      </div>
    </div>
  </Tip>
}

const conversations = [
  { value: 'new_each', label: threadPolicies.new_each, detail: 'Start a new thread for each run.' },
  { value: 'continue', label: threadPolicies.continue, detail: 'Keep the conversation and its context across runs.' },
  { value: 'fresh_session', label: threadPolicies.fresh_session, detail: 'Keep the thread but start each run without earlier context.' },
]

function RunSettings({ stack, schedule, draft, info, home, patch }: {
  stack: boolean; schedule: ListedSchedule; draft: ScheduleDraft; info: ReturnType<typeof facts>; home: string; patch?: (value: InlineEdits) => void
}) {
  const { t } = useCardTokens()
  const { providers, accounts, loading } = useMachineLists(schedule.holder || undefined)
  const threadId = schedule.proposal!.thread_id
  const key = `${threadId}:${draft.provider.kind}:${draft.provider.instance}`
  const catalog = useComposer(state => state.catalog?.key === key ? state.catalog.status : null)
  const refreshing = useComposer(state => state.catalogLoading === key)
  const status = catalog ?? providers.find(p => p.kind === draft.provider.kind)
  const model = draft.model && findModel(status?.models ?? [], draft.model)
  const agent = model ? agentLabel(draft, model.display_name) : info.agent
  const fixed = schedule.machine.kind === 'fixed' ? schedule.machine : null
  const mode = draft.permission_mode ?? 'supervised'
  if (!patch) return <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, rowGap: 4, flexShrink: 0 }}>
    <text style={{ color: t.textSecondary, fontSize: 13, lineHeight: 18, minWidth: 0, flexShrink: 1 }}>{[info.where, info.policy, agent].join(' · ')}</text>
    <Tip label={'The agent ' + PERMISSION_WORDS[mode] + '.'}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Icon source={RG.shield} size={13} color={info.elevated ? t.warning : t.textSecondary} />
        <Label weight={500} color={mode === 'full-access' ? t.red : t.text} size={13}>{info.permission}</Label>
      </div>
    </Tip>
  </div>
  return <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.lg, flexShrink: 0, borderTopWidth: 1, borderColor: t.cardEdge, paddingTop: SPACE.lg }}>
    <FactPair stacked={stack}
      left={<Setting stack={stack} label="Model & effort" provider={draft.provider.kind} value={agent}
        tip={[draft.model || draft.provider.kind, draft.effort && draft.effort + ' effort'].filter(Boolean).join(' · ')}
        control={patch && (trigger => <ModelPicker provider={draft.provider} providers={catalog ? [catalog] : selectableProviders(providers, draft.provider.kind)} model={draft.model} effort={draft.effort}
          accounts={accounts} accountInstance={draft.provider.instance} canPickModel canPickProvider={false}
          canReload={!!status?.supports_model_switch} loading={loading || refreshing} busy={false}
          onReload={() => void loadCatalog(threadId, draft.provider, draft.project_id, true, schedule.holder || undefined)
            .catch(error => reportError('Could not refresh models', error))}
          onModelChange={async (model, effort) => { patch({ model: model || null, effort: effort ?? null }); return true }}
          onEffortChange={async effort => { patch({ effort }); return true }}
          onProviderChange={async () => false}
          trigger={trigger} label={() => agent} />)} />}
      right={<Setting stack={stack} label="Permissions" icon={RG.shield} value={info.permission} chip={info.elevated} danger={mode === 'full-access'}
        tip={'The agent ' + PERMISSION_WORDS[mode] + '.'}
        control={patch && (trigger => <PermissionPicker mode={mode} kind={draft.provider.kind} status={status}
          labels={permissionLabels} trigger={trigger} onChange={permission_mode => patch({ permission_mode })} />)} />} />
    <FactPair stacked={stack}
      left={<Setting stack={stack} label="Runs on" icon={N.laptop} value={info.where}
        tip={draft.machine.kind === 'any' ? 'Try the home computer first, then any online computer with this project.' : 'Runs on ' + (info.where === 'This computer' ? 'this computer' : info.where) + '.'}
        control={patch && (trigger => <MenuChip trigger={trigger} label="Runs on" testId="schedule-target" value={draft.machine.kind}
          options={[{ value: 'home', label: home }, { value: 'any', label: 'Any available computer' }, ...(fixed ? [{ value: 'fixed', label: fixed.name }] : [])]}
          onChange={value => patch({ machine: value === 'fixed' && fixed ? fixed : { kind: value === 'any' ? 'any' : 'home' } })} />)} />}
      right={<Setting stack={stack} label="Conversation" icon={T.chatBubble} value={info.policy}
        tip={conversations.find(item => item.value === draft.thread_policy)!.detail}
        control={patch && (trigger => <MenuChip trigger={trigger} label="Conversation" testId="schedule-thread" value={draft.thread_policy}
          options={conversations} onChange={value => patch({ thread_policy: value as ScheduleDraft['thread_policy'] })} />)} />} />
  </div>
}
