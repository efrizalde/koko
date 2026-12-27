// A schedule's page (#297): what it asks, when it runs, where, and which agent runs it, then one sentence saying what will
// happen and one button to save. The rest (how runs use threads, what happens to a run that can't start on time, permissions,
// a cron line) is under More options. An existing schedule leads with that sentence, a fix for a failed last run, and ends
// with its past runs. The agent row reuses the new chat's model picker (`composer/ModelPicker.tsx`), so a schedule is set up
// the way a chat is started.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { onlyFullAccess } from '../../../../packages/koko-client/src/permissionModes.ts'
import { daysOfTiming, missedDefaultForKind } from '../../../../packages/koko-client/src/scheduleTiming.ts'
import { findModel, modelQualifier, selectorEffort, triggerTraits } from '../../../../packages/koko-client/src/models.ts'
import type {
  PermissionMode,
  ProviderInstance,
  Schedule,
  ScheduleDraft,
  ScheduleMachine,
  ScheduleRun,
  ScheduleTiming,
} from '../../../../packages/koko-client/src/types.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { ensureLoaded, loadProviders, useComposer } from '../composer/store.ts'
import { useEditableFocusNote, useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { accountLead, ModelPicker, ModelTriggerLabel } from '../composer/ModelPicker.tsx'
import { PermissionPicker } from '../composer/PermissionPicker.tsx'
import { ProjectPickChip } from '../composer/Tray.tsx'
import { CheckMark, PickerItem, PickerMenu } from '../composer/Menu.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine, machineHub, useMachines } from '../machines/index.ts'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { TimePicker } from '../kit/TimePicker.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Collapse } from '../motion/kit.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Icon, ICONS } from '../icons.tsx'
import { problemLine } from '../problems/describe.ts'
import { openThread } from '../nav/history.ts'
import { N } from '../nav/glyphs.ts'
import { getClient, useApp } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { useControls } from '../kit/controls.ts'
import { withAlpha } from '../kit/Switch.tsx'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { localParts, timingFor } from './proposalTiming.ts'
import { cleanupNote, clockLabel, countdown, daysCaption, fullWhen, outcomeLabel, pausedTitle, presetOf, proposalReview, repoReview, summaryParts, waitingTitle, type Preset } from './format.ts'
import { approveSchedule, createSchedule, createThreadSchedule, loadRuns, machinesNow, markScheduleSeen, moveSchedule, projectCopies, repointSchedule, runScheduleNow, saveSchedule, scheduleState, setScheduleEnabled, useSchedules, type ListedSchedule } from './store.ts'
import { draftFor, draftZone, homeFor, holderMachine, listedProject, moveOffer, projectOn, viewMachine } from './homes.ts'
import { useAlwaysOn } from './alwaysOn.ts'
import { agentLabel, modelAfterAgentPick } from './templates.ts'
import { scheduleEditorSpoken, type ScheduleEditorAction } from './scheduleEditorSpoken.ts'
import { savedProvider, selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'

const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** Paused: two bars, drawn like the kit glyphs (black stroke, tinted). */
const PAUSE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="#000" stroke-width="2.25" stroke-linecap="round" d="M9 6.5v11M15 6.5v11"/></svg>'
/** One label column for every form row, More options included (the longest is "Use a cron line"). */
const LABEL_WIDTH = 112

function firstLine(text: string) {
  return text.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 120) ?? ''
}

/** The schedule as this window edits it: the project as listed here, Runs on as this computer says it (`homes.ts`). */
function draftOf(schedule: ListedSchedule): ScheduleDraft {
  const names = (id: string) => machineHub().set.displayName(id)
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    project_id: listedProject(schedule.project_id, schedule.holder, projectCopies()),
    provider: schedule.provider,
    model: schedule.model ?? null,
    effort: schedule.effort ?? null,
    permission_mode: schedule.permission_mode ?? null,
    machine: viewMachine(schedule.machine, schedule.holder, machinesNow(), names),
    timing: schedule.timing,
    time_zone: schedule.time_zone,
    thread_policy: schedule.thread_policy,
    delivery: schedule.delivery ?? 'queue',
    missed: schedule.missed,
    enabled: schedule.enabled,
  }
}

/**
 * Save the edited draft where the schedule lives, or move it to the machine that should keep it now. The draft goes out in the
 * terms of the machine it is sent to; Runs on that reads the same as before stays as stored ("home" on fedora is fedora).
 */
async function saveTo(schedule: ListedSchedule, draft: ScheduleDraft) {
  const m = machinesNow()
  const project = projectOn(draft.project_id, schedule.holder, m, projectCopies())
  if (!project) throw new Error(`${machineHub().set.displayName(schedule.holder)} doesn’t have this project. Add it there, or choose another project.`)
  const sameMachine = JSON.stringify(draft.machine) === JSON.stringify(draftOf(schedule).machine)
  const body = draftFor({ ...draft, machine: sameMachine ? schedule.machine : draft.machine }, project)
  // Only a change of Runs on moves it; a schedule made before moves with its Move button, never silently on another edit.
  const home = sameMachine ? schedule.holder : homeFor(draft.machine, schedule.holder, m)
  if (home === schedule.holder) return saveSchedule(schedule, body)
  return moveSchedule(schedule, holderMachine(home, m), body)
}

export function ScheduleEditor({ schedule }: { schedule: ListedSchedule | null }) {
  const editableFocus = useEditableFocusNote()
  const ownerRef = useKeyboardOwnerRef()
  const t = useTheme()
  const g = useGlass()
  const creating = useSchedules((s) => s.creating)
  const target = creating?.target
  const timeZone = useSchedules((s) => s.timeZone)
  const timeZones = useSchedules((s) => s.timeZones)
  const projects = useApp((s) => s.projects).filter((p) => p.id !== '00000000-0000-0000-0000-000000000000')
  const connection = useApp((s) => s.status)
  const providers = useComposer((s) => s.providers)
  const settings = useComposer((s) => s.settings)
  const accounts = useComposer((s) => s.accounts)
  const loading = useComposer((s) => s.providersLoading)
  const machines = useMachines()
  // ACP agents are accounts of one machine, which a schedule's harness picker (instance `default`) can't name.
  const available = useMemo(() => selectableProviders(providers).filter((p) => p.available && p.kind !== 'acp'), [providers])
  useEffect(() => {
    if (connection === 'open') ensureLoaded()
  }, [connection])

  const initial = (): ScheduleDraft => {
    if (schedule) return draftOf(schedule)
    const fallback = savedProvider(available, settings?.default_provider) ?? available[0]
    const timing: ScheduleTiming = creating?.timing ?? { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }
    const projectId = creating?.projectId ?? projects[0]?.id ?? ''
    return {
      name: creating?.name ?? '',
      prompt: creating?.prompt ?? '',
      project_id: projectId,
      provider: target?.thread.provider ?? { kind: fallback?.kind ?? 'claude-code', instance: 'default' },
      model: target?.thread.model ?? null,
      effort: target?.thread.effort ?? null,
      permission_mode: target?.thread.permission_mode ?? settings?.default_permission_mode ?? 'supervised',
      machine: target?.holder ? { kind: 'fixed', machine_id: target.holder, name: machineHub().set.displayName(target.holder) } : { kind: 'home' },
      timing,
      time_zone: draftZone({ editing: false, keeper: target?.holder ?? '', current: scheduleState().timeZone, zones: scheduleState().timeZones }),
      thread_policy: target ? 'continue' : 'new_each',
      delivery: 'queue',
      missed: missedDefaultForKind(timing.kind),
      enabled: true,
    }
  }
  const [draft, setDraft] = useState<ScheduleDraft>(initial)
  const { renderer } = useGpuix()
  const nameField = useRef<PublicInstance>(null)
  const nameEditMenu = useEditMenu({ value: draft.name, testId: 'schedule-name', elementId: () => nameField.current?.id ?? null, focus: () => { if (nameField.current) renderer?.focusElement?.(nameField.current.id) } })
  // "Certain days" and "Every weekday" are both weekly timings: the choice stays what was picked, even on Monday to Friday.
  const [preset, setPreset] = useState<Preset>(() => presetOf(draft.timing))
  const [saving, setSaving] = useState(false)
  const [moving, setMoving] = useState(false)
  const [repointing, setRepointing] = useState(false)
  const [approving, setApproving] = useState(false)
  const [cardAction, setCardAction] = useState<'resume' | 'run' | null>(null)
  // One editor action at a time, so a completion cannot overwrite another action's spoken line.
  const busy = saving || moving || repointing || approving || cardAction !== null
  const [error, setError] = useState('')
  const [action, setAction] = useState<ScheduleEditorAction>(null)
  const actionName = () => draft.name.trim() || schedule?.name || firstLine(draft.prompt) || 'the schedule'
  const saved = schedule ? draftOf(schedule) : null
  const dirty = !saved || JSON.stringify(saved) !== JSON.stringify(draft)
  // A schedule saved elsewhere (paused, resumed, or moved on by a run) replaces the form when it still shows the copy it was
  // opened from: compared with that copy, not the new one, which would count every outside change as an edit.
  const shown = useRef(saved ? JSON.stringify(saved) : '')
  useEffect(() => {
    if (!schedule) return
    const next = draftOf(schedule)
    if (JSON.stringify(draft) === shown.current) {
      setDraft(next)
      setPreset(presetOf(next.timing))
    }
    shown.current = JSON.stringify(next)
  }, [schedule?.updated_at, schedule?.enabled])
  // The first provider list may arrive after a new form opened: take its default agent.
  useEffect(() => {
    if (schedule || target || !available.length || available.some((p) => p.kind === draft.provider.kind)) return
    const fallback = savedProvider(available, settings?.default_provider) ?? available[0]!
    setDraft((d) => ({ ...d, provider: { kind: fallback.kind, instance: 'default' } }))
  }, [available.length])
  // A shared schedule (#300) follows its entry in the repository's file: the form shows it, and changes go through the file.
  const locked = !!schedule?.repo
  const patch = (next: Partial<ScheduleDraft>) => {
    if (locked) return
    setError('')
    setAction((current) => current?.landed ? null : current)
    setDraft((d) => ({ ...d, ...next }))
  }
  const choose = (next: Preset) => {
    if (locked) return
    setPreset(next)
    const timing = timingFor(next, draft.timing)
    patch({ timing, ...(schedule ? {} : { missed: missedDefaultForKind(timing.kind) }) })
  }
  // A new schedule's zone follows its keeper, including a keeper that answers after the form opened.
  // There is no zone control to override, and an existing schedule never takes this path.
  useEffect(() => {
    if (schedule) return
    const keeper = target?.holder ?? homeFor(draft.machine, undefined, machinesNow())
    const zone = draftZone({ editing: false, keeper, current: draft.time_zone, zones: timeZones })
    if (zone !== draft.time_zone) setDraft((d) => ({ ...d, time_zone: zone }))
  }, [schedule, target?.holder, draft.machine, draft.time_zone, timeZones, machines])

  // ---- the timing preview: the next three times, or why the timing isn't valid ----
  const [preview, setPreview] = useState<{ times: string[]; error?: string | null } | null>(null)
  const timingKey = JSON.stringify([draft.timing, draft.time_zone])
  useEffect(() => {
    let live = true
    const handle = setTimeout(() => {
      void getClient()
        ?.call('schedules.preview', { timing: draft.timing, time_zone: draft.time_zone, count: 5 })
        .then((result) => { if (live) setPreview(result) })
        .catch(() => { if (live) setPreview(null) })
    }, draft.timing.kind === 'cron' ? 200 : 0)
    return () => { live = false; clearTimeout(handle) }
  }, [timingKey])

  // ---- the agent ----
  const status = available.find((p) => p.kind === draft.provider.kind)
  const models = status?.models ?? []
  const current = draft.model ? findModel(models, draft.model) : models.find((m) => m.is_default)
  const traits = triggerTraits(current, draft.model ?? undefined)
  const effortLabel = draft.effort ?? selectorEffort(current, draft.model ?? undefined) ?? current?.default_effort ?? null
  const account = draft.provider.instance !== 'default' ? accounts.find((a) => a.provider.kind === draft.provider.kind && a.provider.instance === draft.provider.instance) ?? null : null
  // Agent and model are picked from lists, never typed (#301). A saved value the lists no longer know
  // (an agent removed, a model renamed) stays visible by its saved name instead of blanking.
  const agentName = agentLabel(draft.provider.kind, PROVIDER_LABEL[draft.provider.kind], draft.provider.kind)
  const modelName = agentLabel(draft.model, current?.display_name, agentName)
  const permission: PermissionMode = onlyFullAccess(status ?? draft.provider.kind) ? 'full-access' : draft.permission_mode ?? 'supervised'

  const save = async () => {
    if (busy) return
    if (!draft.prompt.trim()) { setAction(null); return setError('Write what the agent should do each time.') }
    if (!draft.project_id) { setAction(null); return setError('Choose a project for this schedule.') }
    const name = actionName()
    setSaving(true)
    setError('')
    setAction({ kind: schedule ? 'save' : 'create', name })
    try {
      const body = { ...draft, permission_mode: permission }
      if (schedule) await saveTo(schedule, body)
      else if (target) await createThreadSchedule(draft, target)
      else await createSchedule(body)
      // Creating, moving, and a save that changes keeper open a fresh editor, so those landed states stay silent. Saving in place keeps this one, so its landed line can speak.
      setAction(schedule ? { kind: 'save', name, landed: true } : null)
    } catch (e) {
      setAction(null)
      setError(problemLine(e, { action: schedule ? 'save the schedule' : 'create the schedule' }))
    } finally {
      setSaving(false)
    }
  }

  // ---- the summary ----
  const timingError = preview?.error ?? null
  const fixed = draft.machine.kind === 'fixed' ? machines.find((row) => row.machineId === (draft.machine as { machine_id: string }).machine_id) : undefined
  const machineName = draft.machine.kind === 'fixed' ? (fixed?.name ?? draft.machine.name) : 'this computer'
  const projectName = projects.find((p) => p.id === draft.project_id)?.name
  const next = dirty || !schedule ? (preview?.times[0] ?? null) : (schedule.next_run_at ?? null)
  // The machine that will keep the timer once saved, named when it isn't the one that runs it.
  const here = machinesNow()
  const machineChanged = !schedule || JSON.stringify(draft.machine) !== JSON.stringify(draftOf(schedule).machine)
  const home = target?.holder ?? (schedule && !machineChanged ? schedule.holder : homeFor(draft.machine, schedule?.holder, here))
  const runsOn = draft.machine.kind === 'home' ? '' : draft.machine.kind === 'fixed' ? (draft.machine.machine_id === here.localId ? '' : draft.machine.machine_id) : null
  const keeper = runsOn === home ? undefined : home ? (machines.find((row) => row.machineId === home)?.name ?? home) : null
  const parts = timingError ? null : summaryParts({ draft, machine: machineName, keeper, projectName, next, creating: !schedule })
  // A schedule kept where the machine that runs it can't take over its timer: offer a move to the machine that runs it, or for
  // "any computer" to one that stays on.
  const alwaysOn = useAlwaysOn(keeper !== undefined && !dirty && !!schedule && !schedule.unavailable && draft.machine.kind === 'any')
  const offer = schedule && !dirty ? moveOffer(schedule, here, (id) => !!machines.find((row) => row.machineId === id && !row.offline)) ?? (alwaysOn.includes(holderMachine(schedule.holder, here)) ? null : alwaysOn[0] ?? null) : null
  const offerName = offer ? machines.find((row) => row.machineId === offer)?.name ?? offer : ''
  const move = async () => {
    if (!schedule || !offer || busy) return
    setMoving(true)
    setError('')
    setAction({ kind: 'move', name: actionName(), detail: offerName })
    try {
      await moveSchedule(schedule, offer)
      setAction(null)
    } catch (e) {
      setAction(null)
      setError(problemLine(e, { action: 'move the schedule' }))
    } finally {
      setMoving(false)
    }
  }
  const holderName = schedule?.holder ? machines.find((row) => row.machineId === schedule.holder)?.name ?? 'its computer' : ''
  const lastFailed = schedule?.last_run?.outcome === 'failed' ? schedule.last_run : null
  // Paused by the daemon because the kept thread moved: offer the moved thread, a new thread, or a plain
  // resume (which re-checks the thread and pauses again if it is still moved).
  const movedTarget = schedule?.moved_thread ?? null
  const movedName = movedTarget
    ? movedTarget.machine_id
      ? machines.find((row) => row.machineId === movedTarget.machine_id)?.name ?? movedTarget.machine_name ?? 'another computer'
      : schedule?.holder
        ? holderName
        : 'this computer'
    : ''
  const repoint = async (target: { thread_id: string; machine_id?: string } | null) => {
    if (!schedule || busy) return
    const next: ScheduleEditorAction = target
      ? { kind: 'repoint-moved', name: actionName(), detail: movedName }
      : { kind: 'repoint-new', name: actionName() }
    setRepointing(true)
    setError('')
    setAction(next)
    try {
      const landed = await repointSchedule(schedule, target)
      setAction(landed && next ? { ...next, landed: true } : null)
    } finally {
      setRepointing(false)
    }
  }
  const card = { ...settingsCardStyle(t, g), borderRadius: 13 }
  const reviewAgent = `${agentName}${current?.display_name ? ` (${current.display_name})` : ''}`
  const review = schedule ? (repoReview(schedule, reviewAgent) ?? proposalReview(schedule, reviewAgent)) : null
  const proposed = !schedule?.repo && !!review
  // Approves the content this page shows: the hash it was read with. A newer edit (to the file, or the agent's revision) is
  // refused by the daemon. Unsaved changes here would not be what gets approved, so approving waits until they are saved or undone.
  const approve = async () => {
    const hash = schedule?.repo?.content_hash ?? schedule?.proposal?.content_hash
    if (!schedule || !hash || busy || dirty) return
    setApproving(true)
    setError('')
    setAction({ kind: 'approve', name: actionName() })
    try {
      await approveSchedule(schedule, hash)
    } finally {
      setAction(null)
      setApproving(false)
    }
  }
  // The problem card actions hold the same lock while they run, so they cannot run beside a save, move, repoint, or approve.
  const resume = async () => {
    if (!schedule || busy) return
    setCardAction('resume')
    try {
      await setScheduleEnabled(schedule, true)
    } finally {
      setCardAction(null)
    }
  }
  const runNow = async () => {
    if (!schedule || busy) return
    setCardAction('run')
    try {
      await runScheduleNow(schedule)
    } finally {
      setCardAction(null)
    }
  }
  // Opening a schedule clears its count of failed runs nobody has seen (#106).
  useEffect(() => {
    if (schedule && !schedule.unavailable && (schedule.unseen_failed_runs ?? 0) > 0) void markScheduleSeen(schedule)
  }, [schedule?.id, schedule?.unseen_failed_runs])

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div role="status" aria-live="polite" aria-label={scheduleEditorSpoken(action, error)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div onAuxClick={nameEditMenu.onAuxClick} style={{ display: 'flex', width: '100%' }}>
      <textarea
        ref={(el) => { nameField.current = el; ownerRef(el) }} testId="schedule-name"
        aria-label="Name"
        placeholder={firstLine(draft.prompt) || 'Schedule name'}
        value={draft.name}
        minRows={1}
        maxRows={3}
        onFocus={editableFocus.onFocus}
        onBlur={editableFocus.onBlur}
        onChange={(e) => patch({ name: (e.value ?? '').replace(/\n/g, '') })}
        theme={{ text: t.text, caret: t.text }}
        style={{ width: '100%', padding: 0, fontSize: 28, lineHeight: 34, fontWeight: 650, color: t.text, backgroundColor: 'transparent' }}
      />
      </div>
      {nameEditMenu.menu}
      {schedule && parts && <div style={{ paddingTop: 16 }}><Summary parts={parts} prominent tone={!draft.enabled ? 'paused' : lastFailed ? 'failed' : 'on'} /></div>}
      {review && (
        <div style={{ paddingTop: 10 }}>
          <ProblemRow
            testId={proposed ? 'schedule-proposed' : 'schedule-shared'}
            tone={review.tone}
            icon={proposed ? N.schedules : N.folder}
            title={review.title}
            body={dirty && review.approve ? `${review.body} Save or undo your changes to approve it.` : review.body}
            detail={'detail' in review ? review.detail : undefined}
            primary={review.approve && !dirty ? { label: proposed ? 'Approve' : 'Approve on this computer', busy: approving, disabled: busy, testId: 'schedule-approve', onClick: () => void approve() } : undefined}
          />
        </div>
      )}
      {schedule?.unavailable && (
        <div style={{ paddingTop: 10 }}>
          <ProblemRow testId="schedule-unavailable" tone="neutral" icon="offline" title={`${holderName} is offline`} body={`This schedule is kept on ${holderName}. You can change it when ${holderName} is back.`} />
        </div>
      )}
      {offer && (
        <div style={{ paddingTop: 10 }}>
          <ProblemRow
            testId="schedule-move-offer"
            tone="info"
            icon={N.laptop}
            title={draft.machine.kind === 'any' ? `${offerName} stays on` : `Let ${offerName} keep the timer`}
            body={`Then it runs even while ${schedule?.holder ? holderName : 'this computer'} sleeps.`}
            primary={{ label: `Move to ${offerName}`, busy: moving, disabled: busy, testId: 'schedule-move', onClick: () => void move() }}
          />
        </div>
      )}
      {schedule && !schedule.unavailable && cleanupNote(schedule) && (
        <div style={{ paddingTop: 10 }}>
          <ProblemRow testId="schedule-cleanup" tone="info" icon={N.clock} title={cleanupNote(schedule)!.title} body={cleanupNote(schedule)!.body} />
        </div>
      )}
      {schedule?.waiting_reason && !schedule.unavailable && (
        <div style={{ paddingTop: 10 }}>
          <ProblemRow testId="schedule-waiting" tone="info" icon={N.clock} title={waitingTitle(schedule.waiting_reason)} body={schedule.waiting_reason} />
        </div>
      )}
      {schedule?.paused_reason && !schedule.unavailable && (
        <div style={{ paddingTop: 10 }}>
          {pausedTitle(schedule.paused_reason) === 'Paused · needs permission' ? (
            <ProblemRow
              testId="schedule-permission-paused"
              tone="warning"
              icon={N.alert}
              title="Paused · needs permission"
              body={schedule.paused_reason}
              primary={{ label: 'Resume', busy: cardAction === 'resume', disabled: busy, testId: 'schedule-resume-permission', onClick: () => void resume() }}
              secondary={{ label: 'Run now', busy: cardAction === 'run', disabled: busy, testId: 'schedule-run-now-permission', onClick: () => void runNow() }}
            />
          ) : (
            <ProblemRow
              testId="schedule-thread-moved"
              tone="warning"
              icon={N.laptop}
              title={movedTarget ? `Its thread moved to ${movedName}` : 'Its thread moved'}
              body={schedule.paused_reason}
              primary={
                movedTarget
                  ? { label: `Continue on ${movedName}`, busy: repointing, disabled: busy, testId: 'schedule-repoint-moved', onClick: () => void repoint({ thread_id: movedTarget.thread_id, machine_id: movedTarget.machine_id ?? '' }) }
                  : { label: 'Start a new thread', busy: repointing, disabled: busy, testId: 'schedule-repoint-new', onClick: () => void repoint(null) }
              }
              secondary={
                movedTarget
                  ? { label: 'Start a new thread', busy: repointing, disabled: busy, testId: 'schedule-repoint-new', onClick: () => void repoint(null) }
                  : { label: 'Resume anyway', busy: cardAction === 'resume', disabled: busy, testId: 'schedule-resume-anyway', onClick: () => void resume() }
              }
            />
          )}
        </div>
      )}
      {lastFailed && (
        <div style={{ paddingTop: 10 }}>
          {lastFailed.thread_id ? (
            <ProblemRow
              testId="schedule-last-failed"
              tone="danger"
              title="The last run failed"
              body={lastFailed.reason ?? 'Open its thread to see why.'}
              primary={{ label: 'Open thread', onClick: () => openThread(lastFailed.thread_id!, lastFailed.machine_id || schedule!.holder || undefined) }}
              secondary={{ label: 'Try again', busy: cardAction === 'run', disabled: busy, onClick: () => void runNow() }}
            />
          ) : (
            <ProblemRow
              testId="schedule-last-failed"
              tone="danger"
              title="The last run didn’t start"
              body={lastFailed.reason ?? 'Try again, or check the agent and the computer it runs on.'}
              primary={{ label: 'Try again', busy: cardAction === 'run', disabled: busy, onClick: () => void runNow() }}
            />
          )}
        </div>
      )}

      <div testId="schedule-prompt-card" style={{ ...card, display: 'flex', flexDirection: 'column', gap: 6, padding: 14, marginTop: schedule ? 20 : 16 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18} weight={500}>What should the agent do each time?</Label>
        <TextArea testId="schedule-prompt" label="What should the agent do each time?" placeholder="Check last night’s CI runs and open an issue for each new failure" value={draft.prompt} onChange={(prompt) => patch({ prompt })} minRows={2} maxRows={14} size="lg" bare />
      </div>

      <div testId="schedule-when" style={{ ...card, display: 'flex', flexDirection: 'column', padding: 14, marginTop: 12 }}>
        <WhenCard preset={preset} timing={draft.timing} preview={preview} timingError={timingError} onPreset={choose} onTiming={(timing) => patch({ timing })} />
      </div>

      <div style={{ ...card, display: 'flex', flexDirection: 'column', paddingLeft: 14, paddingRight: 14, paddingTop: 4, paddingBottom: 4, marginTop: 12 }}>
        {target ? <>
          <CardRow icon={N.schedules} label="Continue in" testId="schedule-target-thread">
            <Label color={t.text} size={13} lineHeight={18}>{target.thread.title || 'Untitled thread'}</Label>
          </CardRow>
          <CardRow icon={N.laptop} label="Computer" divided>
            <Label color={t.text} size={13} lineHeight={18}>{machineName}</Label>
          </CardRow>
          <CardRow lead={<ProviderMark kind={draft.provider.kind} size={15} />} label="Agent" divided>
            <Label color={t.text} size={13} lineHeight={18}>{`${modelName} · ${draft.permission_mode}`}</Label>
          </CardRow>
        </> : <>
        <CardRow icon={N.laptop} label="Computer" testId="schedule-runs-on">
          <MachinePicker value={draft.machine} projectName={projectName} onChange={(machine) => patch({ machine, time_zone: draftZone({ editing: !!schedule, keeper: homeFor(machine, undefined, machinesNow()), current: draft.time_zone, zones: timeZones }) })} />
        </CardRow>
        <CardRow icon={N.folder} label="Project" divided>
          <ProjectPickChip projectId={draft.project_id || null} projects={projects} onPick={(project_id) => patch({ project_id })} />
        </CardRow>
        <CardRow lead={<ProviderMark kind={draft.provider.kind} size={15} />} label="Agent" divided>
          <ModelPicker
            provider={draft.provider}
            providers={available}
            model={draft.model}
            effort={draft.effort}
            canPickModel
            canPickProvider
            canReload={!!status?.available && status.supports_model_switch}
            loading={loading}
            busy={false}
            accounts={accounts}
            accountInstance={draft.provider.instance}
            onAccountChange={async (instance) => { patch({ provider: { ...draft.provider, instance: instance ?? 'default' } }); return true }}
            onModelChange={async (model, effort) => { patch({ model: model || null, effort: effort ?? null }); return true }}
            onEffortChange={async (effort) => { patch({ effort }); return true }}
            onProviderChange={async (provider: ProviderInstance, choice) => {
              // A different agent clears the model (a model picked from its own list is kept): a name
              // carried over from another agent would be a broken automation.
              const model = modelAfterAgentPick(draft.provider.kind, provider.kind, draft.model ?? null, choice?.model)
              patch({ provider, model, effort: model ? (choice?.effort ?? draft.effort) : null })
              return true
            }}
            onReload={() => void loadProviders(true, draft.project_id || undefined)}
            side="bottom"
            lead={accountLead(draft.provider.kind, account)}
            label={() => (
              <ModelTriggerLabel
                account={account}
                model={modelName}
                qualifier={modelQualifier(models, current)}
                fast={traits.fast}
                effort={effortLabel ? formatEffort(effortLabel) : null}
                traits={traits.labels}
              />
            )}
          />
        </CardRow>
        </>}
      </div>

      <MoreOptions open={preset === 'cron' || review?.approve || undefined}>
        {!target && <FormRow label="Each run">
          <MenuChip
            testId="schedule-thread"
            label="Each run"
            value={draft.thread_policy}
            onChange={(value) => patch({ thread_policy: value as ScheduleDraft['thread_policy'] })}
            options={[
              { value: 'new_each', label: 'Starts a new thread', detail: 'Each run is its own thread you can open.' },
              { value: 'continue', label: 'Adds to one thread', detail: 'Every run continues the same conversation.' },
              { value: 'fresh_session', label: 'Adds to one thread, new session', detail: 'Every run starts fresh, without the earlier runs’ context.' },
            ]}
          />
        </FormRow>}
        {draft.thread_policy === 'continue' && <FormRow label="If busy">
          <MenuChip
            testId="schedule-delivery"
            label="If busy"
            value={draft.delivery ?? 'queue'}
            onChange={(value) => patch({ delivery: value as ScheduleDraft['delivery'] })}
            options={[
              { value: 'queue', label: 'Queue', detail: 'Wait behind the turn in progress, then run.' },
              { value: 'steer_or_start', label: 'Steer or start', detail: 'Join the running turn when it is safe; otherwise queue and show Queued until delivered.' },
            ]}
          />
        </FormRow>}
        <FormRow label="If it can’t run">
          <MenuChip
            testId="schedule-missed"
            label="If it can’t run"
            value={draft.missed}
            onChange={(value) => patch({ missed: value as ScheduleDraft['missed'] })}
            options={[
              { value: 'run_once', label: 'Run once when possible', detail: 'Runs missed while this computer was off become one late run.' },
              { value: 'skip', label: 'Skip that run', detail: 'Wait for the next time instead.' },
            ]}
          />
        </FormRow>
        {!target && <FormRow label="Permissions">
          <PermissionPicker mode={permission} kind={draft.provider.kind} status={status} onChange={(mode) => patch({ permission_mode: mode })} />
        </FormRow>}
        {(draft.time_zone || timeZone) && draft.timing.kind !== 'every_hours' && draft.timing.kind !== 'after_finish' && (
          <FormRow label="Time zone">
            <Label color={t.textSecondary} size={13} lineHeight={18}>{draft.time_zone || timeZone}</Label>
          </FormRow>
        )}
        <FormRow label="Use a cron line">
          <Switch
            aria-label="Use a cron line"
            testId="schedule-use-cron"
            checked={preset === 'cron'}
            onCheckedChange={(on) => choose(on ? 'cron' : presetOf(timingFor('weekdays', draft.timing)))}
          />
          <Label color={t.textTertiary} size={12} lineHeight={16}>For timings the choices above can’t express.</Label>
        </FormRow>
      </MoreOptions>

      {!schedule && parts && <div testId="schedule-summary" style={{ paddingTop: 18 }}><Summary parts={parts} tone="on" /></div>}
      {(!schedule || dirty) && !locked && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: schedule ? 'flex-start' : 'flex-end', gap: 10, paddingTop: 14 }}>
          {schedule && <Button testId="schedule-revert" variant="ghost" disabled={busy} onClick={() => { setError(''); setAction(null); setDraft(draftOf(schedule)); setPreset(presetOf(schedule.timing)) }}>Discard changes</Button>}
          <Button testId="schedule-save" variant="primary" size="lg" icon={schedule ? undefined : N.plus} busy={saving} disabled={busy || !dirty || !!timingError || !!schedule?.unavailable} onClick={() => void save()}>
            {schedule ? 'Save changes' : 'Create schedule'}
          </Button>
        </div>
      )}
      {error && <div style={{ paddingTop: 8, display: 'flex', justifyContent: schedule ? 'flex-start' : 'flex-end' }}><Label color={t.red} size={12} lineHeight={16}>{error}</Label></div>}

      {schedule && <PastRuns schedule={schedule} />}
    </div>
  )
}

/** A row of the "runs with" card: a glyph and its name, the picker after them. */
function CardRow({ icon, lead, label, children, testId, divided }: { icon?: string; lead?: ReactNode; label: string; children: ReactNode; testId?: string; divided?: boolean }) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'center', minWidth: 0, minHeight: 44, gap: 10, borderTopWidth: divided ? 1 : 0, borderColor: t.cardEdge }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, width: LABEL_WIDTH - 14, flexShrink: 0 }}>
        <div style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center' }}>{lead ?? (icon && <Icon source={icon} size={15} color={t.textSecondary} />)}</div>
        <Label color={t.textSecondary} size={13} lineHeight={18}>{label}</Label>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, flexGrow: 1, flexShrink: 1, paddingTop: 6, paddingBottom: 6 }}>{children}</div>
    </div>
  )
}

/** A form row: its label in the shared column, the controls after it. */
function FormRow({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'flex-start', minWidth: 0, minHeight: 32 }}>
      <div style={{ width: LABEL_WIDTH, flexShrink: 0, paddingTop: 6 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18}>{label}</Label>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, flexGrow: 1, flexShrink: 1, minHeight: 30 }}>{children}</div>
    </div>
  )
}

/**
 * What happens next, as a card: a status tile, the next run with a countdown, and how often, where and what a sleeping computer
 * means. `prominent` is the existing schedule's version at the top of its page.
 */
function Summary({ parts, prominent, tone }: { parts: { headline: string; detail: string; next: string | null }; prominent?: boolean; tone: 'on' | 'paused' | 'failed' }) {
  const t = useTheme()
  const c = useControls()
  const now = useMinute()
  const until = parts.next ? countdown(parts.next, now) : null
  const glyph = tone === 'paused' ? { source: PAUSE, fg: t.textSecondary, bg: c.chip.bg } : tone === 'failed' ? { source: ICONS.failed, fg: t.red, bg: withAlpha(t.red, 0.14) } : { source: N.clock, fg: c.chip.selFg, bg: c.chip.selBg }
  const size = prominent ? 40 : 32
  return (
    <div testId={prominent ? 'schedule-summary' : undefined} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: prominent ? 14 : 12, paddingLeft: 14, borderRadius: 13, backgroundColor: tone === 'on' ? c.acc(t.variant === 'dark' ? 0.1 : 0.06) : c.chip.bg }}>
      <div style={{ display: 'flex', width: size, height: size, flexShrink: 0, alignItems: 'center', justifyContent: 'center', borderRadius: prominent ? 12 : 10, backgroundColor: glyph.bg }}>
        <Icon source={glyph.source} size={prominent ? 20 : 17} color={glyph.fg} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8 }}>
          <Label color={t.text} size={prominent ? 17 : 14} lineHeight={prominent ? 23 : 20} weight={600}>{parts.headline}</Label>
          {until && <Label color={c.chip.selFg} size={prominent ? 15 : 13} lineHeight={prominent ? 23 : 20} weight={600}>{until}</Label>}
        </div>
        <Label color={t.textSecondary} size={12.5} lineHeight={18}>{parts.detail}</Label>
      </div>
    </div>
  )
}

/** The current time, moved on once a minute, for countdowns. */
export function useMinute(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const handle = setInterval(() => setNow(new Date()), 30_000)
    return () => clearInterval(handle)
  }, [])
  return now
}

/** "› More options": closed by default, open while a cron line is in use. */
function MoreOptions({ open: forced, children }: { open?: boolean; children: ReactNode }) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const shown = open || !!forced
  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 18 }}>
      <div
        testId="schedule-more-options"
        role="button"
        tabIndex={0}
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOpen(!shown) }}
        style={{ display: 'flex', alignItems: 'center', gap: 6, alignSelf: 'flex-start', height: 28, paddingLeft: 4, paddingRight: 8, marginLeft: -4, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}
      >
        <Chevron open={shown} size={12} color={t.textSecondary} />
        <Label color={t.textSecondary} size={13} lineHeight={18} weight={500}>More options</Label>
      </div>
      <Collapse open={shown}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}>{children}</div>
      </Collapse>
    </div>
  )
}

/** A chip that opens a menu of choices, each with an optional line explaining it. */
/** `shown` replaces the chip's text when the choice reads on into the control after it ("Every [4] hours"). */
export function MenuChip({ value, options, onChange, label, testId, shown, icon, trigger }: { trigger?: (open: boolean) => ReactNode; icon?: string; value: string; options: readonly { value: string; label: string; detail?: string }[]; onChange: (value: string) => void; label: string; testId?: string; shown?: string }) {
  const t = useTheme()
  const current = options.find((option) => option.value === value)
  const detailed = options.some((option) => option.detail)
  return (
    <PickerMenu
      testId={testId}
      side="bottom"
      align="start"
      width={detailed ? 300 : undefined}
      minWidth={200}
      padding={6}
      gap={2}
      label={label}
      rootStyle={trigger ? { flexDirection: 'column' } : undefined}
      trigger={trigger ?? ((open) => <PickerChip open={open} label={label} icon={icon} bare={!!icon} truncate={!!icon}>{shown ?? current?.label ?? value}</PickerChip>)}
    >
      {options.map((option) => (
        <PickerItem key={option.value} id={option.value} testId={testId && `${testId}-${option.value}`} onSelect={() => onChange(option.value)} style={detailed ? { minHeight: 40, paddingTop: 4, paddingBottom: 4, paddingLeft: 10, paddingRight: 10 } : { minHeight: 30, paddingLeft: 10, paddingRight: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Label color={t.text} size={13} lineHeight={18}>{option.label}</Label>
            {option.detail && <Label color={t.textSecondary} size={12} lineHeight={16}>{option.detail}</Label>}
          </div>
          <CheckMark color={t.text} visible={option.value === value} />
        </PickerItem>
      ))}
    </PickerMenu>
  )
}

/** The When card's segments; the three day presets are one segment, told apart by the day pills. */
type Segment = 'days' | 'hours' | 'once'
const SEGMENTS: { value: Segment; label: string }[] = [
  { value: 'days', label: 'Days of the week' },
  { value: 'hours', label: 'On an interval' },
  { value: 'once', label: 'Once' },
]
const segmentOf = (preset: Preset): Segment => (preset === 'every_hours' || preset === 'after_finish' ? 'hours' : preset === 'once' ? 'once' : 'days')

/**
 * When it runs, as something to look at: the kind of repeat, the time of day as the largest thing on the page, the days as pills
 * to tap, and the next runs as calendar tiles. A cron line (More options) takes the card's place with its field.
 */
interface TimingPanel {
  zoneField: ReactNode
  once?: { date: string; time: string; set: (date: string, time: string) => void }
}

const repeats = [
  { value: 'daily', label: 'Daily' }, { value: 'days', label: 'Weekly' },
  { value: 'every_hours', label: 'Interval' }, { value: 'once', label: 'Once' }, { value: 'cron', label: 'Cron' },
]

export function WhenCard({ preset, timing, preview, timingError, onPreset, onTiming, panel }: { panel?: TimingPanel; preset: Preset; timing: ScheduleTiming; preview: { times: string[]; error?: string | null } | null; timingError: string | null; onPreset: (preset: Preset) => void; onTiming: (timing: ScheduleTiming) => void }) {
  const t = useTheme()
  const passed = !!preview && preview.times.length === 0 && !timingError
  const repeat = preset === 'weekdays' ? 'days' : preset === 'after_finish' ? 'every_hours' : preset
  const fields = timing.kind === 'cron' ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      {!panel && <Label color={t.textSecondary} size={13} lineHeight={18}>Cron line</Label>}
      <TextField testId="schedule-cron" label="Cron line" mono width={panel ? 176 : 220} invalid={!!timingError} placeholder="30 9 * * 1-5" value={timing.expr} onChange={(expr) => onTiming({ kind: 'cron', expr })} />
    </div>
  ) : <TimingControls panel={panel} timing={timing} onChange={onTiming} onPreset={onPreset} />
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: panel ? 8 : 14 }}>
      {panel ? <>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <MenuChip testId="schedule-preset" label="Repeat" icon={N.schedules} value={repeat} options={repeats}
            trigger={open => <PickerChip square icon={N.schedules} open={open}>{repeats.find(r => r.value === repeat)?.label}</PickerChip>}
            onChange={value => { if (value !== repeat) onPreset(value as Preset) }} />
          {repeat !== 'every_hours' && fields}
          {panel.zoneField}
        </div>
        {repeat === 'every_hours' && fields}
        {timing.kind === 'weekly' && <DayPills compact days={timing.days} onChange={days => onTiming({ ...timing, days })} />}
      </> : <>
        {preset !== 'cron' && <div style={{ display: 'flex' }}>
          <Segmented testId="schedule-preset" aria-label="Repeat" options={SEGMENTS} value={segmentOf(preset)} onChange={(value) => onPreset(value === 'hours' ? (preset === 'after_finish' ? 'after_finish' : 'every_hours') : value === 'once' ? 'once' : 'weekdays')} />
        </div>}
        {fields}
        <div style={{ height: 1, marginLeft: -14, marginRight: -14, backgroundColor: t.cardEdge }} />
      </>}
      {timingError ? (
        <div testId="schedule-preview"><Label color={t.red} size={12} lineHeight={16}>{timingError}</Label></div>
      ) : passed ? (
        <div testId="schedule-preview"><Label color={t.red} size={12} lineHeight={16}>That time has passed. Pick one in the future.</Label></div>
      ) : (
        !panel && <NextRuns times={preview?.times ?? []} />
      )}
    </div>
  )
}

/** What a repeat needs besides itself: the time and days, the hours between runs, or the date and time. */
function TimingControls({ timing, onChange, onPreset, panel }: { panel?: TimingPanel; timing: ScheduleTiming; onChange: (timing: ScheduleTiming) => void; onPreset: (preset: Preset) => void }) {
  const t = useTheme()
  switch (timing.kind) {
    case 'once': {
      const parts = panel?.once ?? localParts(timing.at)
      const set = (date: string, time: string) => {
        if (panel?.once) return panel.once.set(date, time)
        const next = new Date(`${date}T${time}:00`)
        if (!Number.isNaN(next.getTime())) onChange({ kind: 'once', at: next.toISOString() })
      }
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <TimeHero compact={!!panel} value={parts.time} onChange={(time) => set(parts.date, time)} />
          <Label color={t.textSecondary} size={13} lineHeight={18}>on</Label>
          {panel
            ? <TextField testId="schedule-date" label="Date" width={120} placeholder="YYYY-MM-DD" value={parts.date} onChange={date => set(date, parts.time)} />
            : <DateField value={parts.date} onCommit={date => set(date, parts.time)} />}
        </div>
      )
    }
    case 'every_hours':
    case 'after_finish': {
      const afterFinish = timing.kind === 'after_finish'
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Label color={t.text} size={15} lineHeight={20} weight={500}>Every</Label>
            {timing.kind === 'every_hours' ? (
              <NumberField testId="schedule-hours" label="Hours between runs" value={timing.hours} min={1} max={168} unit={timing.hours === 1 ? 'hour' : 'hours'} onCommit={(hours) => onChange({ ...timing, hours })} />
            ) : (
              <NumberField testId="schedule-after-finish-minutes" label="Minutes after the previous run finishes" value={timing.minutes} min={1} max={10080} unit={timing.minutes === 1 ? 'minute' : 'minutes'} onCommit={(minutes) => onChange({ ...timing, minutes })} />
            )}
            {afterFinish && <Label color={t.textSecondary} size={13} lineHeight={18} style={{ flexShrink: 1 }}>after the previous run finishes</Label>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Switch aria-label="Count from when the previous run finishes" testId="schedule-after-finish" checked={afterFinish} onCheckedChange={(on) => onPreset(on ? 'after_finish' : 'every_hours')} />
            <Label color={panel ? t.textSecondary : t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 1 }}>{panel ? 'Count from the end of the previous run' : 'Count from when the previous run finishes, so a long run pushes the next one out.'}</Label>
          </div>
        </div>
      )
    }
    case 'daily':
    case 'weekly': {
      if (panel) return <TimeHero compact value={timing.time} onChange={time => onChange({ ...timing, time })} />
      const days = daysOfTiming(timing)
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 22, flexWrap: 'wrap' }}>
          <TimeHero value={timing.time} onChange={(time) => onChange({ ...timing, time })} />
          <DayPills days={days} onChange={(next) => onChange(next.length === 7 ? { kind: 'daily', time: timing.time } : { kind: 'weekly', days: next, time: timing.time })} />
        </div>
      )
    }
    case 'cron':
      return null
  }
}

/** The seven days as round pills: tap to add or drop one. Under them, what the days amount to ("Every weekday"). */
function DayPills({ days, onChange, compact }: { compact?: boolean; days: readonly number[]; onChange: (days: number[]) => void }) {
  const t = useTheme()
  const c = useControls()
  const caption = daysCaption(days)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        {DAYS.map((letter, day) => {
          const on = days.includes(day)
          return (
            <div
              key={day}
              testId={`schedule-day-${day}`}
              role="checkbox"
              aria-checked={on}
              aria-label={DAY_NAMES[day]}
              tabIndex={0}
              onClick={() => onChange(on ? days.filter((d) => d !== day) : [...days, day].sort())}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onChange(on ? days.filter((d) => d !== day) : [...days, day].sort()) }}
              style={{
                display: 'flex',
                width: compact ? 26 : 32,
                height: compact ? 26 : 32,
                borderRadius: 16,
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                backgroundColor: on ? c.chip.selBg : c.chip.bg,
                hover: { backgroundColor: on ? c.primary.hover : c.chip.hover },
                focusVisible: { borderWidth: 2, borderColor: c.focus },
              }}
            >
              <Label color={on ? c.chip.selFg : t.textSecondary} size={12} lineHeight={16} weight={600} style={{ pointerEvents: 'none' }}>{letter}</Label>
            </div>
          )
        })}
      </div>
      {(!compact || !days.length) && <div testId="schedule-days-caption" style={{ display: 'flex' }}><Label color={days.length ? t.textSecondary : t.warning} size={12} lineHeight={16}>{caption}</Label></div>}
    </div>
  )
}

/** "9:00 AM" → `{ main: "9:00", period: "AM" }`; a 24-hour locale has no period. */
function clockParts(time: string): { main: string; period: string } {
  const [hour, minute] = time.split(':').map(Number)
  const parts = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).formatToParts(new Date(2000, 0, 1, hour ?? 0, minute ?? 0))
  const period = parts.find((part) => part.type === 'dayPeriod')?.value ?? ''
  return { main: parts.filter((part) => part.type !== 'dayPeriod').map((part) => part.value).join('').trim(), period }
}

/** The time of day, large, on a tile that opens the kit time picker on the chosen hour and minute. */
function TimeHero({ value, onChange, compact }: { compact?: boolean; value: string; onChange: (time: string) => void }) {
  const t = useTheme()
  const c = useControls()
  const { main, period } = clockParts(value)
  return (
    <PickerMenu
      testId="schedule-time"
      side="bottom"
      align="start"
      padding={6}
      minWidth={0}
      trigger={(open) => compact ? (
        <PickerChip icon={N.clock} square open={open} label="Time">{clockLabel(value)}</PickerChip>
      ) : (
        <div aria-label={`Time, ${clockLabel(value)}`} style={{ display: 'flex', alignItems: 'center', gap: 6, height: 54, paddingLeft: 14, paddingRight: 10, borderRadius: 13, cursor: 'pointer', backgroundColor: open ? c.chip.open : c.chip.bg, hover: { backgroundColor: c.chip.hover } }}>
          <Label color={t.text} size={32} lineHeight={38} weight={650} style={{ pointerEvents: 'none' }}>{main}</Label>
          {period && <Label color={t.textSecondary} size={15} lineHeight={20} weight={600} style={{ paddingTop: 8, pointerEvents: 'none' }}>{period}</Label>}
          <div style={{ display: 'flex', paddingLeft: 2, pointerEvents: 'none' }}><Icon source={N.chevronDown} size={12} color={t.textSecondary} /></div>
        </div>
      )}
    >
      <TimePicker testId="schedule-time-picker" value={value} onChange={onChange} width={168} />
    </PickerMenu>
  )
}

const tileWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
const tileTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })


/**
 * The next runs as calendar tiles: weekday, day of the month, time. Runs a few hours apart share a day, so there the time is the
 * large figure and the day the small one. The first tile is tinted.
 */
function NextRuns({ times }: { times: string[] }) {
  const t = useTheme()
  const c = useControls()
  if (!times.length) return <div style={{ height: 64 }} />
  const dates = times.slice(0, 5).map((iso) => new Date(iso))
  const hourly = dates.some((at, i) => i > 0 && at.toDateString() === dates[i - 1]!.toDateString())
  return (
    <div testId="schedule-preview" style={{ display: 'flex', gap: 8 }}>
      {dates.map((at, i) => {
        const first = i === 0
        const [top, big, bottom] = hourly ? [`${tileWeekday.format(at)} ${at.getDate()}`, tileTime.format(at), ''] : [tileWeekday.format(at), String(at.getDate()), tileTime.format(at)]
        return (
          <div key={at.toISOString()} testId={`schedule-next-${i}`} aria-label={fullWhen(at.toISOString())} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flexGrow: 1, flexBasis: 0, minWidth: 0, maxWidth: 120, height: 64, borderRadius: 10, backgroundColor: first ? c.acc(t.variant === 'dark' ? 0.12 : 0.07) : c.chip.bg, borderWidth: first ? 1 : 0, borderColor: c.chip.selBg }}>
            <Label color={first ? c.chip.selFg : t.textSecondary} size={11} lineHeight={14} weight={500}>{top}</Label>
            <Label color={first ? c.chip.selFg : t.text} size={hourly ? 15 : 18} lineHeight={23} weight={650}>{big}</Label>
            {bottom && <Label color={t.textTertiary} size={11} lineHeight={14}>{bottom}</Label>}
          </div>
        )
      })}
    </div>
  )
}

/** `YYYY-MM-DD`, committed when it parses. */
function DateField({ value, onCommit }: { value: string; onCommit: (date: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(new Date(`${text}T00:00:00`).getTime())
  return (
    <TextField
      testId="schedule-date"
      label="Date"
      width={120}
      invalid={!valid}
      placeholder="2026-12-01"
      value={text}
      onChange={(next) => {
        setText(next)
        if (/^\d{4}-\d{2}-\d{2}$/.test(next) && !Number.isNaN(new Date(`${next}T00:00:00`).getTime())) onCommit(next)
      }}
    />
  )
}

/**
 * Where a run starts: this computer, one machine of the network, or any online machine with the project. Always shown; with
 * no other machine it says this computer runs it and how to add another.
 */
function MachinePicker({ value, projectName, onChange }: { value: ScheduleMachine; projectName?: string; onChange: (machine: ScheduleMachine) => void }) {
  const t = useTheme()
  const rows = useMachines()
  const local = rows.find((row) => row.isLocal)
  const others = rows.filter((row) => !row.isLocal && row.member)
  const fixed = value.kind === 'fixed' ? rows.find((row) => row.machineId === value.machine_id) : undefined
  if (!others.length && value.kind === 'home') {
    const openMachines = () => void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('machines'))
    // One line, as tall as the other rows: the machine, then the way to add another. The button's own padding sits after the dot.
    return (
      <div testId="schedule-machine-single" style={{ display: 'flex', alignItems: 'center', gap: 6, height: 30, paddingLeft: 2, minWidth: 0 }}>
        <MachineBadge glyph={glyphOfMachine(local?.machineId ?? '')} size={16} />
        <Label color={t.text} size={13} lineHeight={18} weight={500}>This computer</Label>
        <Label color={t.textTertiary} size={13} lineHeight={18}>·</Label>
        <Button testId="schedule-add-machine" variant="ghost" accent size="sm" onClick={openMachines} style={{ marginLeft: -6 }}>Add a computer</Button>
      </div>
    )
  }
  const label = value.kind === 'any' ? 'Any computer that’s online' : value.kind === 'fixed' ? (fixed?.name ?? value.name) : 'This computer'
  const item = (id: string, name: string, detail: string, checked: boolean, pick: () => void, badge?: string) => (
    <PickerItem key={id} id={id} testId={`schedule-machine-${id}`} onSelect={pick} style={{ minHeight: 40, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flexGrow: 1, minWidth: 0 }}>
        {badge ? <MachineBadge glyph={glyphOfMachine(badge)} size={18} /> : <div style={{ display: 'flex', width: 18, height: 18, alignItems: 'center', justifyContent: 'center' }}><Icon source={N.globe} size={14} color={t.textSecondary} /></div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexShrink: 1 }}>
          <Label color={t.text} weight={500} size={13} lineHeight={18}>{name}</Label>
          <Label color={t.textSecondary} size={12} lineHeight={16}>{detail}</Label>
        </div>
      </div>
      <CheckMark color={t.text} visible={checked} />
    </PickerItem>
  )
  return (
    <>
      <PickerMenu
        testId="schedule-machine"
        side="bottom"
        align="start"
        width={320}
        padding={6}
        gap={2}
        trigger={(open) => (
          <PickerChip open={open} label={`Runs on ${label}`} icon={value.kind === 'any' ? N.globe : undefined} lead={value.kind !== 'any' ? <MachineBadge glyph={glyphOfMachine(fixed?.machineId ?? local?.machineId ?? '')} size={16} /> : undefined}>
            {label}
          </PickerChip>
        )}
      >
        {item('home', 'This computer', local ? `${local.name} · runs here` : 'Runs here', value.kind === 'home', () => onChange({ kind: 'home' }), local?.machineId)}
        {others.map((row) =>
          item(row.machineId, row.name, row.offline ? 'Offline now · runs are skipped while it’s away' : 'Online · runs there', value.kind === 'fixed' && value.machine_id === row.machineId, () => onChange({ kind: 'fixed', machine_id: row.machineId, name: row.name }), row.machineId),
        )}
        {item('any', 'Any computer that’s online', `This one first, else another that has ${projectName ?? 'the project'}`, value.kind === 'any', () => onChange({ kind: 'any' }))}
      </PickerMenu>
      {fixed?.offline && <Label color={t.textTertiary} size={12} lineHeight={16}>Offline now</Label>}
    </>
  )
}

/** The last 14 runs as small squares, oldest first: green ran, red didn't start, grey skipped, outlined while starting. */
function RunStrip({ runs }: { runs: ScheduleRun[] }) {
  const t = useTheme()
  const c = useControls()
  return (
    <div testId="schedule-run-strip" style={{ display: 'flex', gap: 3 }}>
      {runs.slice(0, 14).reverse().map((run) => (
        <div key={run.id} aria-label={`${outcomeLabel(run)}, ${fullWhen(run.started_at)}`} style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: run.outcome === 'started' || run.outcome === 'succeeded' ? withAlpha(t.green, 0.75) : run.outcome === 'failed' ? t.red : run.outcome === 'skipped' ? c.chip.hover : 'transparent', borderWidth: run.outcome === 'starting' ? 1 : 0, borderColor: t.textTertiary }} />
      ))}
    </div>
  )
}

function PastRuns({ schedule }: { schedule: ListedSchedule }) {
  const t = useTheme()
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null)
  const [olderRunsExist, setOlderRunsExist] = useState(false)
  const [error, setError] = useState('')
  // Every change to the schedule (a run started or finished) reads the runs again.
  useEffect(() => {
    let live = true
    loadRuns(schedule)
      .then((next) => { if (live) { setRuns(next.runs); setOlderRunsExist(next.olderRunsExist); setError('') } })
      .catch((e) => { if (live) setError(problemLine(e, { action: 'load the past runs' })) })
    return () => { live = false }
  }, [schedule.id, schedule.last_run?.id, schedule.last_run?.outcome, schedule.last_run?.queued])
  return (
    <div testId="schedule-runs" style={{ display: 'flex', flexDirection: 'column', paddingTop: 36 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingBottom: 8 }}>
        <Label color={t.text} size={14} lineHeight={20} weight={600}>Past runs</Label>
        {runs && runs.length > 0 && <RunStrip runs={runs} />}
      </div>
      {error && <Label color={t.red} size={12}>{error}</Label>}
      {runs && runs.length === 0 && <Label color={t.textSecondary} size={13} lineHeight={19.5}>No runs yet.</Label>}
      {runs?.map((run) => {
        const glyph = run.outcome === 'started' || run.outcome === 'succeeded' ? { source: ICONS.check, color: t.green } : run.outcome === 'failed' ? { source: ICONS.failed, color: t.red } : run.outcome === 'skipped' ? null : { source: N.clock, color: t.textTertiary }
        return (
          <div key={run.id} testId={`schedule-run-${run.id}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minHeight: 40, paddingTop: 6, paddingBottom: 6 }}>
            <div style={{ display: 'flex', width: 16, height: 18, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{glyph ? <Icon source={glyph.source} size={14} color={glyph.color} /> : <div style={{ width: 9, height: 2, borderRadius: 1, backgroundColor: t.textTertiary }} />}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18}>{outcomeLabel(run)}</Label>
              <Label color={t.textTertiary} size={12} lineHeight={16}>
                {[fullWhen(run.started_at), run.late_note, run.reason ?? run.machine_name].filter(Boolean).join(' · ')}
              </Label>
              {(run.output ?? run.check_output) && (
                <Label color={t.textSecondary} size={12} lineHeight={16}>{(run.output ?? run.check_output)!.split('\n').slice(0, 3).join('\n')}</Label>
              )}
            </div>
            {run.thread_id && (run.outcome === 'started' || run.outcome === 'failed' || run.queued) && (
              <Button testId={`schedule-run-open-${run.id}`} variant="ghost" size="sm" onClick={() => openThread(run.thread_id!, run.machine_id || schedule.holder || undefined)}>Open thread</Button>
            )}
          </div>
        )
      })}
      {runs && olderRunsExist && (
        <div testId="schedule-runs-older-note" style={{ paddingTop: 6, paddingLeft: 26 }}>
          <Label color={t.textTertiary} size={12} lineHeight={16}>{`Showing the ${runs.length} most recent runs.`}</Label>
        </div>
      )}
    </div>
  )
}

