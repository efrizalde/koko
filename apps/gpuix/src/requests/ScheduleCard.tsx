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
import { withAlpha } from '../kit/Switch.tsx'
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
import { approvalHint, choices, editOrder, reviewOrder, facts, type InlineEdits, proposalDraft, retainedEdits, reviewedHash, reviewKey, scheduleKey, threadPolicies, validZone } from './scheduleProposal.ts'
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
  const { height } = useWindowSize({ intervalMs: 300 })
  // Leave room for the action bar, chat input and window controls when the pane is short.
  const bodyHeight = Math.max(175, height - 356)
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
  const stackSettings = width < 406 || (width < 520 && shown.thread_policy !== 'new_each')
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
  useExpandShortcut(focused && !collapsed && (editing || hidden > 0) && !busy, toggle)
  const rows = editing ? ['Save and approve', 'Cancel'] : choices
  function change(next: Mode) {
    setNavigating(false)
    setNote('')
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
  const revised = p.revision > 1
  const nextRun = info.next || times?.error || (times ? 'No upcoming run' : 'Checking next run…')
  const disabled = editing && (!zoneValid || !draft.prompt.trim() || !times?.times.length || !!times.error)
  if (busy) return <CardShell testId="schedule-busy" stealFocus={false}><StatusRow label={busy} /></CardShell>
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.lg, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.lg }}>
        <Tip label={nextRun}>
          <div style={{ display: 'flex', flexDirection: 'column', width: 48, alignItems: 'center', borderRadius: RADIUS.md, borderWidth: 1, borderColor: t.cardEdge, overflow: 'hidden' }}>
            {info.day ? <>
              <div style={{ display: 'flex', width: '100%', justifyContent: 'center', backgroundColor: c.chip.selBg }}>
                <Label color={c.accentFg} size={11} lineHeight={17} weight={600}>{info.month?.toLocaleUpperCase()}</Label>
              </div>
              <Label color={t.text} size={21} lineHeight={30} weight={600}>{info.day}</Label>
            </> : <Icon source={N.schedules} size={22} color={t.textSecondary} style={{ marginTop: SPACE.lg, marginBottom: SPACE.lg }} />}
          </div>
        </Tip>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, gap: SPACE.xxs }}>
          {editing
            ? <TextField testId="schedule-name" label="Name" placeholder="Schedule name" value={draft.name} onChange={name => patch({ name })} />
            : <Label color={t.text} size={18} lineHeight={24} weight={600} style={{ lineClamp: 2 }}>{s.name}</Label>}
          <Label color={t.textSecondary} size={12} lineHeight={17}>
            {(editing ? 'Edit schedule' : 'Schedule proposal') + (revised ? ` · Revised (rev ${p.revision}) · ${relativeTime(p.proposed_at, now.getTime())}` : '')}
          </Label>
        </div>
        {editing && <Tip label="More options in Schedules" size={28}>
          <IconButton icon={N.settings} label="More options" onClick={() => { openSchedule(listKey(s.holder, s.id)); goPage('schedules') }} />
        </Tip>}
        <Tip label="Hide while I read" size={28}>
          <IconButton icon={N.chevronDown} testId="request-hide" label="Hide while I read" onClick={onHide} />
        </Tip>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.lg, minWidth: 0, maxHeight: bodyHeight, overflowY: 'scroll' }}>
        {editing ? <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.md, flexShrink: 0, padding: SPACE.xxs }}>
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
        </div> : <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.md, flexShrink: 0 }}>
          <Icon source={RG.clock} color={t.iconSecondary} size={16} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.xxs, minWidth: 0, flexShrink: 1 }}>
            <Label color={t.text} weight={600} size={14} lineHeight={20}>{info.when}</Label>
            <Label color={t.textSecondary} size={13} lineHeight={18}>{nextRun}</Label>
          </div>
        </div>}

        {editing ? <RunSettings stack={stackSettings} schedule={s} draft={draft} home={home} patch={patch} /> :
        <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.sm, flexShrink: 0 }}>
          <FactPair stacked={stackSettings}
            left={<Fact provider={s.provider.kind} tip="Model and reasoning effort" value={info.agent} />}
            right={<Fact icon={RG.shield} tip={'The agent ' + PERMISSION_WORDS[s.permission_mode ?? 'supervised'] + '.'}
              value={info.permission} chip={info.elevated} danger={s.permission_mode === 'full-access'} />} />
          <FactPair stacked={stackSettings}
            left={<Fact icon={N.laptop} tip="Computer that runs the prompt" value={info.where} />}
            right={<Fact icon={T.chatBubble} tip="Where each run appears" value={info.policy} />} />
        </div>}

        <Well style={{ marginTop: 0, paddingLeft: SPACE.lg, paddingRight: SPACE.lg, flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.sm, marginBottom: SPACE.xs, height: 24 }}>
            <Icon source={T.note} size={14} color={t.textSecondary} />
            <Label color={t.textSecondary} size={12} weight={500}>Prompt</Label>
            <div style={{ flexGrow: 1 }} />
            {(editing || hidden > 0) && <Tip label={expanded ? 'Show less' : 'Show full prompt'} shortcut={['⌘', 'E']}>
              <div style={{ display: 'flex' }}>
                <Button variant="ghost" size="sm" icon={expanded ? N.chevronDown : T.expand}
                  testId={expanded ? 'schedule-less' : 'schedule-expand'} onClick={toggle}>
                  {expanded ? 'Show less' : editing ? 'Expand' : `Show ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`}
                </Button>
              </div>
            </Tip>}
          </div>
          {editing
            ? <TextArea startAtTop testId="schedule-prompt" bare placeholder="What should the agent do each time?" label="Prompt" value={draft.prompt}
                minRows={4} maxRows={expanded ? 10 : 4} onChange={prompt => patch({ prompt })} />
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
          }} /> : <Label color={t.textSecondary} size={13} lineHeight={18}>{mode === 'ask'
            ? 'Tell the agent what to change in your message below.'
            : approvalHint(p)}</Label>}
        <div role="group" aria-label="Schedule actions" style={{ display: 'flex', alignItems: 'center', gap: SPACE.sm }}>
          {order.map(i => {
            const label = rows[i]!
            const glyph = editing ? [N.check, T.close][i] : [N.check, N.pencil, T.chatBubble, T.close][i]
            const tip = editing ? label : ['Approve and enable this schedule', 'Edit this proposal here', 'Ask the agent to revise this schedule', 'Reject and delete this proposal'][i]!
            const iconOnly = !editing && width < 400 && (i === 1 || i === 2)
            return <div key={label} style={{ display: 'flex', ...(i === order[0] ? { flexGrow: 1 } : {}) }}>
              <Tip label={tip} shortcut={[String(i + 1)]}>
                <div style={{ display: 'flex', borderRadius: RADIUS.md, ...(navigating && index === i ? { outlineColor: c.focus, outlineWidth: 2 } : {}) }}>
                  <Button variant={i === 0 ? 'primary' : i === 3 || editing ? 'ghost' : 'secondary'} icon={glyph} danger={i === 3}
                    label={label} disabled={i === 0 && disabled} size={width < 480 ? 'sm' : 'md'}
                    testId={`schedule-choice-${i}`} onClick={() => choose(i)}>{iconOnly ? undefined : label}</Button>
                </div>
              </Tip>
            </div>
          })}
        </div>
      </div>
    </div>
    <Hints error={error} right={mode === 'note'
      ? <><Kbd keys={['↵']} /><HintText>reject with note</HintText></>
      : <><Kbd keys={['←', '→']} /><HintText>move</HintText><Kbd keys={['↵']} /><HintText>choose</HintText></>}
      left={!editing && <Button variant="ghost" size="sm" icon={T.note} testId="schedule-note"
        onClick={() => change(mode === 'note' ? 'review' : 'note')}>
        {mode === 'note' ? 'Cancel note' : 'Add rejection note'}
      </Button>} />
  </CardShell>
}

function FactPair({ stacked, left, right }: { stacked: boolean; left: React.ReactNode; right: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: stacked ? 'column' : 'row', gap: SPACE.md }}>
    <div style={{ display: 'flex', minWidth: 0, width: stacked ? '100%' : '51%' }}>{left}</div>
    <div style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}>{right}</div>
  </div>
}

function Fact({ icon, provider, value, tip, chip, danger }: { danger?: boolean; icon?: string; provider?: string; value: string; tip: string; chip?: boolean }) {
  const { t, c } = useCardTokens()
  const color = danger ? c.danger : chip ? c.accentFg : t.text
  return <Tip label={tip} rootStyle={{ flexShrink: 1, minWidth: 0, alignSelf: 'flex-start' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: SPACE.md, minWidth: 0, flexShrink: 1 }}>
      {provider ? <ProviderMark kind={provider} size={16} /> : <Icon source={icon} size={16} color={chip ? color : t.iconSecondary} />}
      <div style={chip ? { backgroundColor: withAlpha(color, 0.13), borderRadius: RADIUS.xs, paddingLeft: SPACE.sm, paddingRight: SPACE.sm } : { flexShrink: 1 }}>
        <Label size={13} lineHeight={18} weight={chip ? 600 : 400} color={color}>{value}</Label>
      </div>
    </div>
  </Tip>
}

function RunSettings({ stack, schedule, draft, home, patch }: {
  stack: boolean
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
  return <div style={{ display: 'flex', flexDirection: 'column', gap: SPACE.xs, flexShrink: 0 }}>
    <FactPair stacked={stack}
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
    <FactPair stacked={stack}
      left={<MenuChip icon={N.laptop} label="Runs on" testId="schedule-target" value={draft.machine.kind}
        options={[{ value: 'home', label: home }, { value: 'any', label: 'Any available computer' }, ...(fixed ? [{ value: 'fixed', label: fixed.name }] : [])]}
        onChange={value => patch({ machine: value === 'fixed' && fixed ? fixed : { kind: value === 'any' ? 'any' : 'home' } })} />}
      right={<MenuChip icon={T.chatBubble} label="Each run" testId="schedule-thread" value={draft.thread_policy}
        options={Object.entries(threadPolicies).map(([value, label]) => ({ value, label }))}
        onChange={value => patch({ thread_policy: value as ScheduleDraft['thread_policy'] })} />} />
  </div>
}
