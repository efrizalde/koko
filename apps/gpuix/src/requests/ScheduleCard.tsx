import { useWindowSize } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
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
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { getNav } from '../nav/store.ts'
import { Tip } from '../nav/overlay.tsx'
import { PERMISSION_WORDS, presetOf } from '../schedules/format.ts'
import { listKey, type ListedSchedule } from '../schedules/homes.ts'
import { MenuChip, timingFor, useMinute, WhenCard } from '../schedules/ScheduleEditor.tsx'
import { approveSchedule, deleteSchedule, holderClient, openSchedule, refreshSchedules, saveSchedule, scheduleState } from '../schedules/store.ts'
import { relativeTime } from '../shared/lib/format.ts'
import { getFocusedPaneId, useApp, usePaneAccess } from '../state.ts'
import { reportError } from '../transcript/store.ts'
import { T } from '../transcript/glyphs.ts'
import { RG } from './glyphs.ts'
import { Label, ProviderMark } from '../ui.tsx'
import { CardShell, Hints, HintText, Kbd, StatusRow, useCardTokens, useExpandShortcut, Well } from './Card.tsx'
import { choices, facts, type InlineEdits, proposalDraft, retainedEdits, reviewedHash, reviewKey, scheduleKey, threadPolicies, validZone } from './scheduleProposal.ts'
import { focusCard } from './ui.ts'

type Mode = 'review' | 'edit' | 'ask' | 'note'
type Preview = { times: string[]; error?: string | null }
type Props = { schedule: ListedSchedule; collapsed: boolean; onHide: () => void }

export function ScheduleCard(props: Props) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [savedEdits, remember] = useState<{ key: string; edits: InlineEdits }>({ key: '', edits: {} })
  const lock = useRef(false)
  const s = props.schedule
  const revision = reviewKey(s)
  const edits = savedEdits.key === revision ? savedEdits.edits : retainedEdits(savedEdits.edits)
  async function decide(action: 'approve' | 'reject', draft?: ScheduleDraft, note?: string) {
    if (lock.current) return
    lock.current = true
    setError('')
    setBusy(action === 'reject' ? 'Rejectingâ€¦' : draft ? 'Saving and approvingâ€¦' : 'Approvingâ€¦')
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
  return <ScheduleReview key={revision} {...props} edits={edits} setEdits={value => remember({ key: revision, edits: value })} error={error} busy={busy} decide={decide} />
}

export function ScheduleReview({ schedule: s, onHide, collapsed, error, busy, decide, preview, edits, setEdits, at }: Props & {
  edits: InlineEdits; setEdits: (value: InlineEdits) => void; at?: Date
  error: string; busy: string; preview?: Preview
  decide: (action: 'approve' | 'reject', draft?: ScheduleDraft, note?: string) => void
}) {
  const { t, c } = useCardTokens()
  const [width, setWidth] = useState(650)
  const narrow = width < 540
  const { height } = useWindowSize({ intervalMs: 300 })
  // Leave room for the action bar, chat input and window controls when the pane is short.
  const editorHeight = Math.max(175, Math.min(narrow ? 466 : 390, height - 356))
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
  const [index, setIndex] = useState(0)
  const [result, setResult] = useState<{ key: string; value: Preview } | null>(null)
  const editing = mode === 'edit'
  // Keep all four labels visible. Below four button widths, preserve reading order in two rows.
  const grid = !editing && width < 648
  const shown = editing ? draft : s
  const { timing, time_zone } = shown
  const zoneValid = validZone(time_zone)
  const timingKey = JSON.stringify([s.holder, timing, time_zone])
  useEffect(() => {
    if (preview || !zoneValid) return
    let live = true
    const timer = setTimeout(async () => {
      try {
        const value = await holderClient(s.holder).call('schedules.preview', { timing, time_zone, count: 1 })
        if (live) setResult({ key: timingKey, value })
      } catch { if (live) setResult({ key: timingKey, value: { times: [], error: 'Next run unavailable' } }) }
    }, editing ? 200 : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [s.holder, timing, time_zone, preview, now, editing, zoneValid, timingKey])
  const times = preview ?? (result?.key === timingKey ? result.value : null)
  const home = s.holder ? machineHub().set.displayName(s.holder) : 'This computer'
  const info = facts(shown, times?.times[0], now, home)
  const toggle = () => setExpanded(v => !v)
  const focused = useApp(() => getFocusedPaneId() === pane.id)
  useExpandShortcut(focused && !collapsed && !editing && !busy, toggle)
  const rows = editing ? ['Save and approve', 'Cancel'] : choices
  function change(next: Mode) {
    setNavigating(false)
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
      else if (!disabled) decide('approve', draft)
    } else if (i === 0) decide('approve')
    else if (i === 1) change('edit')
    else if (i === 2) change('ask')
    else decide('reject', undefined, note.trim())
  }
  const revised = p.revision > 1
  const nextRun = info.next || times?.error || (times ? 'No upcoming run' : 'Checking next run…')
  const disabled = editing && (!zoneValid || !draft.prompt.trim() || !times?.times.length || !!times.error)
  if (busy) return <CardShell testId="schedule-busy" stealFocus={false}><StatusRow label={busy} /></CardShell>
  return <CardShell testId="schedule-card" stealFocus={false} onWidth={setWidth}
    onPointerDown={() => setNavigating(false)} onFocusChange={active => { if (!active) setNavigating(false) }}
    onKey={({ key }) => {
    const action = scheduleKey(key ?? '', index, rows.length, grid)
    if (!action || kitOverlayOpen() || getNav().paletteOpen) return false
    if (action.move !== undefined) {
      setNavigating(true)
      setIndex(action.move)
    }
    else if (action.choose !== undefined) choose(action.choose)
    else if (editing) choose(1)
    else if (mode !== 'review') change('review')
    else onHide()
    return true
  }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.lg, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.lg }}>
        {!editing && info.day && <Tip label={nextRun}>
          <div style={{ display: 'flex', flexDirection: 'column', width: 48, alignItems: 'center', borderRadius: RADIUS.md, borderWidth: 1, borderColor: t.cardEdge, overflow: 'hidden' }}>
            <div style={{ display: 'flex', width: '100%', justifyContent: 'center', backgroundColor: c.chip.selBg }}>
              <Label color={c.accentFg} size={11} lineHeight={17} weight={600}>{info.month?.toLocaleUpperCase()}</Label>
            </div>
            <Label color={t.text} size={21} lineHeight={30} weight={600}>{info.day}</Label>
          </div>
        </Tip>}
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, gap: SPACE.xxs }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.sm, flexWrap: 'wrap' }}>
            <Icon source={N.schedules} color={t.textSecondary} size={15} />
            <Label color={t.textSecondary} size={12} weight={500}>{editing ? 'Edit schedule' : 'Schedule proposal'}</Label>
            {revised && <Label color={c.accentFg} size={12} weight={500}>{`Revised (rev ${p.revision}) · ${relativeTime(p.proposed_at, now.getTime())}`}</Label>}
          </div>
          {!editing && <Label color={t.text} size={18} lineHeight={24} weight={600}>{s.name}</Label>}
        </div>
        {editing && <Tip label="More options in Schedules" size={28}>
          <IconButton icon={N.settings} label="More options" onClick={() => { openSchedule(listKey(s.holder, s.id)); goPage('schedules') }} />
        </Tip>}
        <Tip label="Hide while I read" size={28}>
          <IconButton icon={N.chevronDown} testId="request-hide" label="Hide while I read" onClick={onHide} />
        </Tip>
      </div>

      {editing ? <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md, maxHeight: editorHeight, overflowY: 'scroll', padding: SPACE.xxs }}>
        <TextField testId="schedule-name" leading={<Icon source={N.pencil} size={15} color={t.iconSecondary} />} label="Name" placeholder="Schedule name" value={draft.name} onChange={name => patch({ name })} />
        <WhenCard compact preset={presetOf(timing)} timing={timing} preview={times} timingError={times?.error ?? null}
          onPreset={preset => patch({ timing: timingFor(preset, timing) })}
          onTiming={timing => patch({ timing })} />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: SPACE.md, alignItems: 'center' }}>
          <TextField width={176} label="Time zone" testId="schedule-zone" size="sm" value={time_zone} invalid={!zoneValid}
            leading={<Icon source={N.globe} size={14} color={t.iconSecondary} />} placeholder="Computer time zone"
            onChange={time_zone => patch({ time_zone })} />
          <Button variant="ghost" size="sm" onClick={() => patch({ timing: timingFor(timing.kind === 'cron' ? 'weekdays' : 'cron', timing) })}>
            {timing.kind === 'cron' ? 'Use weekdays' : 'Use cron'}
          </Button>
          <Label color={zoneValid ? t.textSecondary : t.red} size={12} lineHeight={17}>
            {zoneValid ? info.next : 'Enter a time zone such as Asia/Jakarta.'}
          </Label>
        </div>
        <TextArea testId="schedule-prompt" shell={{ flexShrink: 0 }} placeholder="What should the agent do each time?" label="Prompt" value={draft.prompt} minRows={3} maxRows={4} onChange={prompt => patch({ prompt })} />
        <RunSettings width={width} schedule={s} draft={draft} home={home} patch={patch} />
      </div> : <>
        <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md }}>
          <FactPair stacked={width < 608}
            left={<Fact icon={RG.clock} tip="When the schedule runs" value={info.when} />}
            right={<Fact icon={N.arrowRight} tip="First run after approval" value={nextRun} />} />
          <FactPair stacked={narrow}
            left={<Fact provider={s.provider.kind} tip="Model and reasoning effort" value={info.agent} />}
            right={<Fact icon={RG.shield} tip={'The agent ' + PERMISSION_WORDS[s.permission_mode ?? 'supervised'] + '.'}
              value={info.permission} chip={info.elevated} danger={s.permission_mode === 'full-access'} />} />
          <FactPair stacked={narrow}
            left={<Fact icon={N.laptop} tip="Computer that runs the prompt" value={info.where} />}
            right={<Fact icon={T.chatBubble} tip="Where each run appears" value={info.policy} />} />
        </div>
        <Well style={{ marginTop: 0, paddingLeft: SPACE.lg, paddingRight: SPACE.lg }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.sm, marginBottom: SPACE.xs }}>
            <Icon source={T.note} size={14} color={t.textSecondary} />
            <Label color={t.textSecondary} size={12} weight={500}>Prompt</Label>
            <div style={{ flexGrow: 1 }} />
            <Kbd keys={['⌘', 'E']} />
            <Tip label={expanded ? 'Show less' : 'Show full prompt'} shortcut={['⌘', 'E']} size={24}>
              <IconButton size="sm" icon={expanded ? N.chevronDown : T.expand} label={expanded ? 'Show less' : 'Show full prompt'}
                testId={expanded ? 'schedule-less' : 'schedule-expand'} onClick={toggle} />
            </Tip>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, maxHeight: expanded ? 190 : 76, overflowY: expanded ? 'scroll' : 'hidden' }}>
            <text style={{ fontSize: 13, lineHeight: 19, color: t.text, userSelect: 'text', flexShrink: 0 }}>{s.prompt}</text>
          </div>
        </Well>
      </>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md, borderTopWidth: 1, borderColor: t.cardEdge, paddingTop: SPACE.md }}>
        {mode === 'note' ? <TextField autoFocus testId="schedule-reason" label="Tell the agent why" placeholder="Reason for rejecting (optional)" value={note} onChange={setNote}
          interceptKeys={['enter', 'escape']} onKeyDown={e => {
            if (e.key === 'enter') { e.preventDefault(); choose(3) }
            if (e.key === 'escape') { e.preventDefault(); setNote(''); change('review') }
          }} /> : <Label color={t.textSecondary} size={13} lineHeight={18}>{mode === 'ask'
            ? 'Tell the agent what to change in your message below.'
            : revised ? 'Your earlier approval no longer applies. Approve this revision to let it run.' : 'Won’t run until you approve.'}</Label>}
        <div role="group" aria-label="Schedule actions" style={{ display: 'flex', flexDirection: 'column', gap: SPACE.sm }}>
          {(grid ? [0, 2] : [0]).map(start => (
            <div key={start} style={{ display: 'flex', gap: SPACE.sm }}>
              {rows.slice(start, grid ? start + 2 : rows.length).map((label, offset) => {
                const i = start + offset
                const glyph = editing ? [N.check, T.close][i] : [N.check, N.pencil, T.chatBubble, T.close][i]
                const tip = editing ? label : ['Approve and enable this schedule', 'Edit this proposal here', 'Ask the agent to revise this schedule', 'Reject and delete this proposal'][i]!
                return <Tip key={label} label={tip} shortcut={[String(i + 1)]} rootStyle={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
                  <div style={{ display: 'flex', width: '100%', borderRadius: RADIUS.md, ...(navigating && index === i ? { outlineColor: c.focus, outlineWidth: 2 } : {}) }}>
                    <Button block variant={i === 0 ? 'primary' : 'secondary'} icon={glyph} danger={i === 3}
                      label={label} kbd={width < 372 ? undefined : String(i + 1)} disabled={i === 0 && disabled}
                      size={width < 372 ? 'sm' : 'md'} testId={`schedule-choice-${i}`} onClick={() => choose(i)}>{label}</Button>
                  </div>
                </Tip>
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
    <Hints error={error} left={<><Kbd keys={['←', '→']} /><HintText>move</HintText><Kbd keys={['↵']} /><HintText>choose</HintText></>}
      right={!editing && <Button variant="ghost" size="sm" icon={T.note} testId="schedule-note"
        onClick={() => { if (mode === 'note') { setNote(''); change('review') } else change('note') }}>
        {mode === 'note' ? 'Cancel note' : 'Add rejection note'}
      </Button>} />
  </CardShell>
}

function FactPair({ stacked, left, right, editing }: { editing?: boolean; stacked: boolean; left: React.ReactNode; right: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: stacked ? 'column' : 'row', gap: SPACE.md }}>
    <div style={{ display: 'flex', minWidth: 0, width: stacked ? '100%' : editing ? '51%' : '46%' }}>{left}</div>
    <div style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}>{right}</div>
  </div>
}

function Fact({ icon, provider, value, tip, chip, danger }: { danger?: boolean; icon?: string; provider?: string; value: string; tip: string; chip?: boolean }) {
  const { t, c, chipBg } = useCardTokens()
  return <Tip label={tip} rootStyle={{ flexShrink: 1, minWidth: 0, alignSelf: 'flex-start' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.md, minWidth: 0, flexShrink: 1 }}>
      {provider ? <ProviderMark kind={provider} size={16} /> : <Icon source={icon} size={16} color={t.iconSecondary} />}
      <div style={chip ? { backgroundColor: chipBg, borderRadius: RADIUS.xs, paddingLeft: SPACE.sm, paddingRight: SPACE.sm } : { flexShrink: 1 }}>
        <Label size={13} lineHeight={18} weight={chip ? 600 : 400} color={danger ? c.danger : t.text}>{value}</Label>
      </div>
    </div>
  </Tip>
}

function RunSettings({ width, schedule, draft, home, patch }: {
  width: number
  schedule: ListedSchedule; draft: ScheduleDraft; home: string; patch: (value: InlineEdits) => void
}) {
  const { providers, accounts, loading } = useMachineLists(schedule.holder || undefined)
  const threadId = schedule.proposal!.thread_id
  const key = `${threadId}:${draft.provider.kind}:${draft.provider.instance}`
  const catalog = useComposer(state => state.catalog?.key === key ? state.catalog.status : null)
  const refreshing = useComposer(state => state.catalogLoading === key)
  const status = catalog ?? providers.find(p => p.kind === draft.provider.kind)
  const agent = [draft.model || draft.provider.kind, draft.effort].filter(Boolean).join(' · ')
  const fixed = schedule.machine.kind === 'fixed' ? schedule.machine : null
  const stack = width < 406 || (width < 520 && draft.thread_policy !== 'new_each')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.xs, flexShrink: 0 }}>
    <FactPair stacked={stack} editing
      left={<ModelPicker provider={draft.provider} providers={catalog ? [catalog] : providers} model={draft.model} effort={draft.effort}
        accounts={accounts} accountInstance={draft.provider.instance} canPickModel canPickProvider={false}
        canReload={!!status?.supports_model_switch} loading={loading || refreshing} busy={false}
        onReload={() => void loadCatalog(threadId, draft.provider, draft.project_id, true, schedule.holder || undefined)
          .catch(error => reportError('Could not refresh models', error))}
        onModelChange={async (model, effort) => { patch({ model: model || null, effort: effort ?? null }); return true }}
        onEffortChange={async effort => { patch({ effort }); return true }}
        onProviderChange={async () => false}
        label={color => <Label color={color} size={13} truncate>{agent}</Label>} />}
      right={<PermissionPicker mode={draft.permission_mode ?? 'supervised'} kind={draft.provider.kind} status={status}
        onChange={permission_mode => patch({ permission_mode })} />} />
    <FactPair stacked={stack} editing
      left={<MenuChip icon={N.laptop} label="Runs on" testId="schedule-target" value={draft.machine.kind}
        options={[{ value: 'home', label: home }, { value: 'any', label: 'Any available computer' }, ...(fixed ? [{ value: 'fixed', label: fixed.name }] : [])]}
        onChange={value => patch({ machine: value === 'fixed' && fixed ? fixed : { kind: value === 'any' ? 'any' : 'home' } })} />}
      right={<MenuChip icon={T.chatBubble} label="Each run" testId="schedule-thread" value={draft.thread_policy}
        options={Object.entries(threadPolicies).map(([value, label]) => ({ value, label }))}
        onChange={value => patch({ thread_policy: value as ScheduleDraft['thread_policy'] })} />} />
  </div>
}
