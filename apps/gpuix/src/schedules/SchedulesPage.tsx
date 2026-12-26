// The Schedules page (#297): the open schedule's editor and runs, a new schedule, or an empty state. The list is in the
// thread panel's place (`SchedulesSidebar.tsx`) and the actions are in the title bar (`SchedulesBar`).
import { useWindowSize } from '@gpuix/react'
import { useState } from 'react'
import { useSidebarWidth } from '../shell/layout.ts'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Menu, MenuItem, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { LoadFailure } from '../tasks/LoadFailure.tsx'
import { Icon, ICONS } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { timingShort } from './format.ts'
import { SCHEDULE_TEMPLATES, templatePrefill } from './templates.ts'
import { RadioRow } from '../kit/RadioRow.tsx'
import { REPO_SCHEDULES_FILE, scheduleRepoState, type ScheduleSessionsOnDelete } from '../../../../packages/koko-client/src/types.ts'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { ScheduleEditor } from './ScheduleEditor.tsx'
import { listKey, listedProject } from './homes.ts'
import {
  deleteSchedule,
  duplicateSchedule,
  newSchedule,
  openSchedule,
  projectCopies,
  refreshSchedules,
  runScheduleNow,
  setScheduleEnabled,
  setSchedules,
  shareSchedule,
  useSchedules,
  useSchedulesFeed,
} from './store.ts'
import { A } from '../motion/actionGlyphs.ts'
import { openScheduleAction, scheduleActionSpoken, type ScheduleAction } from './scheduleActionSpoken.ts'

export function SchedulesPage({ width }: { width?: number }) {
  const t = useTheme()
  const c = useControls()
  const openId = useSchedules((s) => s.openId)
  const creating = useSchedules((s) => s.creating)
  const schedule = useSchedules((s) => (s.openId ? s.schedules[s.openId] ?? null : null))
  useSchedulesFeed(creating?.target?.holder || schedule?.holder)
  const loaded = useSchedules((s) => s.loaded)
  const error = useSchedules((s) => s.error)
  const hasAny = useSchedules((s) => Object.keys(s.schedules).length > 0)
  const size = useWindowSize({ intervalMs: 300 })
  const sidebar = useSidebarWidth()
  const available = width ?? size.width - 52 - sidebar - 8
  const gutter = Math.max(24, (available - 620) / 2)
  if (error && !loaded) return <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'center' }}><LoadFailure error={error.error} retry={refreshSchedules} /></div>
  if (!creating && !schedule) {
    const empty = !openId && !hasAny
    return (
      <Empty testId="schedules-empty" style={{ flexGrow: 1 }}>
        <EmptyHeader play={false}>
          <EmptyMedia variant="icon" icon={N.schedules} tint={empty ? { fill: c.chip.selBg, edge: c.acc(0.3), backFill: c.acc(t.variant === 'dark' ? 0.12 : 0.07), backEdge: c.acc(0.18), icon: c.chip.selFg } : undefined} />
          <EmptyTitle>{openId ? 'This schedule was deleted' : hasAny ? 'Choose a schedule' : 'No schedules yet'}</EmptyTitle>
          <EmptyDescription>An agent runs your prompt at the times you pick.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button testId="schedules-create" variant="primary" icon="plus" onClick={() => newSchedule()}>New schedule</Button>
          {!openId && <Templates />}
        </EmptyContent>
      </Empty>
    )
  }
  return (
    <>
      <virtual-list testId="schedule-page" style={{ flexGrow: 1, minWidth: 0, minHeight: 0 }}>
        <div key={schedule ? listKey(schedule.holder, schedule.id) : `new-${creating?.nonce}`} style={{ paddingLeft: gutter, paddingRight: gutter, paddingTop: 48, paddingBottom: 96 }}>
          <ScheduleEditor key={schedule ? listKey(schedule.holder, schedule.id) : `new-${creating?.nonce}`} schedule={schedule} />
        </div>
      </virtual-list>
      <DeleteSchedule />
    </>
  )
}

/** Starter templates (#301): each opens a new schedule with its name, prompt and timing filled in, unsaved. */
function Templates() {
  const t = useTheme()
  const c = useControls()
  const card = { ...settingsCardStyle(t, useGlass()), borderRadius: 12 }
  const start = (index: number) => {
    const prefill = templatePrefill(SCHEDULE_TEMPLATES[index]!)
    newSchedule(prefill.prompt, null, { name: prefill.name, timing: prefill.timing })
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, paddingTop: 28, width: 560 }}>
      <Label color={t.textSecondary} size={12} lineHeight={16}>Start from a template</Label>
      <div style={{ display: 'flex', gap: 8, width: '100%' }}>
        {SCHEDULE_TEMPLATES.map((template, i) => (
          <div
            key={template.id}
            testId={`schedules-template-${template.id}`}
            role="button"
            tabIndex={0}
            aria-label={`New schedule from template: ${template.name}`}
            onClick={() => start(i)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') start(i) }}
            style={{ ...card, display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexBasis: 0, minWidth: 0, padding: 11, cursor: 'pointer', hover: { borderColor: c.acc(0.35) }, focusVisible: { borderColor: c.focus } }}
          >
            <div style={{ display: 'flex', width: 26, height: 26, marginBottom: 8, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: c.chip.bg, pointerEvents: 'none' }}>
              <Icon source={N[template.icon]} size={14} color={t.textSecondary} />
            </div>
            <Label color={t.text} size={13} lineHeight={18} weight={600} style={{ pointerEvents: 'none' }}>{template.name}</Label>
            <Label color={t.textSecondary} size={12} lineHeight={16} style={{ pointerEvents: 'none' }}>{template.blurb}</Label>
            <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ pointerEvents: 'none' }}>{timingShort(template.timing)}</Label>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The title-bar row: the open schedule's name and what can be done with it. */
export function SchedulesBar() {
  const t = useTheme()
  const schedule = useSchedules((s) => (s.openId && !s.creating ? s.schedules[s.openId] ?? null : null))
  const creating = useSchedules((s) => s.creating)
  const [action, setAction] = useState<ScheduleAction>(null)
  const busy = !!action && !action.landed
  const ownAction = openScheduleAction(action, schedule ? listKey(schedule.holder, schedule.id) : null)
  const ownBusy = !!ownAction && !ownAction.landed
  const repoState = schedule?.repo ? scheduleRepoState(schedule.repo) : null
  const runnable = !repoState || repoState === 'approved'
  const toggle = async () => {
    if (!schedule || busy) return
    const kind = schedule.enabled ? 'pause' : 'resume'
    const key = listKey(schedule.holder, schedule.id)
    setAction({ kind, name: schedule.name, key })
    const landed = await setScheduleEnabled(schedule, !schedule.enabled)
    setAction(landed ? { kind, name: schedule.name, key, landed: true } : null)
  }
  const run = async () => {
    if (!schedule || busy) return
    setAction({ kind: 'run', name: schedule.name, key: listKey(schedule.holder, schedule.id) })
    try { await runScheduleNow(schedule) } finally { setAction(null) }
  }
  return (
    <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', gap: 8, paddingRight: 8 }}>
      <div testId="schedule-action-announcer" role="status" aria-live="polite" aria-label={scheduleActionSpoken(ownAction)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Label color={t.text} size={13} lineHeight={19.5} weight={500} truncate>{creating ? 'New schedule' : schedule?.name ?? 'Schedules'}</Label>
      <div style={{ flexGrow: 1 }} />
      {creating && <Button testId="schedule-cancel" variant="ghost" onClick={() => setSchedules({ creating: null })}>Cancel</Button>}
      {schedule && !schedule.unavailable && (
        <>
          {/* A shared schedule (#300) pauses, resumes and runs only once this computer approved its current content. */}
          {runnable && <Button testId="schedule-toggle" variant="ghost" busy={ownBusy && ownAction?.kind !== 'run'} disabled={busy && !(ownBusy && ownAction?.kind !== 'run')} onClick={() => void toggle()}>{schedule.enabled ? 'Pause' : 'Resume'}</Button>}
          {runnable && <Button testId="schedule-run-now" busy={ownBusy && ownAction?.kind === 'run'} disabled={busy && !(ownBusy && ownAction?.kind === 'run')} onClick={() => void run()}>Run now</Button>}
          <Menu
            testId="schedule-more"
            align="end"
            trigger={() => (
              <Tip label="More" side="bottom"><div style={{ display: 'flex' }}><IconButton testId="schedule-more-button" icon={A.scheduleMore} label="More" glyph={16} onClick={() => {}} /></div></Tip>
            )}
          >
            <MenuItem id="duplicate" testId="schedule-duplicate" icon={A.duplicateSchedule} label="Duplicate" onSelect={() => void duplicateSchedule(schedule, listedProject(schedule.project_id, schedule.holder, projectCopies()))} />
            {!schedule.repo && <MenuItem id="share" testId="schedule-share" icon={A.shareInSchedules} label={`Share in ${REPO_SCHEDULES_FILE}`} onSelect={() => void shareSchedule(schedule)} />}
            {/* A shared schedule leaves when its entry leaves the file; once retired, its history can be deleted here. */}
            {(!schedule.repo || repoState === 'retired') && (
              <>
                <MenuSeparator />
                <MenuItem id="delete" testId="schedule-delete" icon={A.deleteSchedule} label="Delete…" destructive onSelect={() => setSchedules({ deleting: listKey(schedule.holder, schedule.id) })} />
              </>
            )}
          </Menu>
        </>
      )}
    </div>
  )
}

const SESSION_CHOICES: { value: ScheduleSessionsOnDelete; title: string; description: string }[] = [
  { value: 'keep', title: 'Keep its sessions', description: 'The threads its runs started stay as they are.' },
  { value: 'archive', title: 'Archive its sessions', description: 'Only the threads this schedule started are archived.' },
  { value: 'delete', title: 'Delete its sessions', description: 'Only those threads are deleted, history included. This cannot be undone.' },
]

function DeleteSchedule() {
  const id = useSchedules((s) => s.deleting)
  const schedules = useSchedules((s) => s.schedules)
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<string | null>(null)
  if (id && id !== shown) setShown(id)
  const schedule = schedules[id ?? shown ?? '']
  // Keep is the preselected choice, every time the dialog opens for a schedule.
  const [sessions, setSessions] = useState<ScheduleSessionsOnDelete>('keep')
  const [forId, setForId] = useState<string | null>(null)
  if (id && id !== forId) {
    setForId(id)
    setSessions('keep')
  }
  const [deleting, setDeleting] = useState(false)
  if (!schedule) return null
  const confirm = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      // A refusal (sessions on a machine that can't be reached) keeps the dialog open for another choice.
      if (await deleteSchedule(listKey(schedule.holder, schedule.id), sessions)) {
        setSchedules({ deleting: null })
        openSchedule(null)
      }
    } finally {
      setDeleting(false)
    }
  }
  return (
    <AlertDialog open={!!id} onOpenChange={(open) => { if (!open) setSchedules({ deleting: null }) }} width={448} testId="delete-schedule">
      <div testId="schedule-delete-announcer" role="status" aria-live="polite" aria-label={scheduleActionSpoken(deleting ? { kind: 'delete', name: schedule.name } : null)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <AlertDialogHeader>
        <AlertDialogTitle>{`Delete “${schedule.name}”?`}</AlertDialogTitle>
        <AlertDialogDescription>It stops running, a run in progress is stopped, and its run history is removed.</AlertDialogDescription>
      </AlertDialogHeader>
      <div role="radiogroup" aria-label="Sessions this schedule started" style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 8, paddingRight: 8 }}>
        {SESSION_CHOICES.map((choice) => (
          <RadioRow
            key={choice.value}
            testId={`delete-schedule-sessions-${choice.value}`}
            checked={sessions === choice.value}
            title={choice.title}
            description={choice.description}
            onSelect={() => setSessions(choice.value)}
          />
        ))}
      </div>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="delete-schedule-cancel">Cancel</AlertDialogClose>
        <Button variant="destructive" testId="delete-schedule-confirm" busy={deleting} onClick={() => void confirm()}>Delete schedule</Button>
      </AlertDialogFooter>
    </AlertDialog>
  )
}
