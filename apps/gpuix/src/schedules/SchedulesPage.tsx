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
import { REPO_SCHEDULES_FILE, scheduleRepoState, type ScheduleTiming } from '../../../../packages/koko-client/src/types.ts'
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
          {empty && <Examples />}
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

/** Three ready-made schedules under "No schedules yet": each opens a new schedule with its name, prompt and timing filled in. */
const EXAMPLES: { name: string; prompt: string; timing: ScheduleTiming; icon: string }[] = [
  { name: 'Morning CI check', prompt: 'Check last night’s CI runs and open an issue for each new failure.', timing: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }, icon: N.alert },
  { name: 'Dependency updates', prompt: 'Update outdated dependencies, run the tests, and open a pull request if they pass.', timing: { kind: 'weekly', days: [1], time: '07:30' }, icon: N.refresh },
  { name: 'Triage new issues', prompt: 'Label new issues, close duplicates, and tell me about anything urgent.', timing: { kind: 'every_hours', hours: 4, from: new Date().toISOString() }, icon: N.filter },
]

function Examples() {
  const t = useTheme()
  const c = useControls()
  const card = { ...settingsCardStyle(t, useGlass()), borderRadius: 12 }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, paddingTop: 28, width: 560 }}>
      <Label color={t.textSecondary} size={12} lineHeight={16}>Start from an example</Label>
      <div style={{ display: 'flex', gap: 8, width: '100%' }}>
        {EXAMPLES.map((example, i) => (
          <div
            key={example.name}
            testId={`schedules-example-${i}`}
            role="button"
            tabIndex={0}
            onClick={() => newSchedule(example.prompt, null, { name: example.name, timing: { ...example.timing, ...(example.timing.kind === 'every_hours' ? { from: new Date().toISOString() } : {}) } as ScheduleTiming })}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') newSchedule(example.prompt, null, { name: example.name, timing: example.timing }) }}
            style={{ ...card, display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexBasis: 0, minWidth: 0, padding: 11, cursor: 'pointer', hover: { borderColor: c.acc(0.35) }, focusVisible: { borderColor: c.focus } }}
          >
            <div style={{ display: 'flex', width: 26, height: 26, marginBottom: 8, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: c.chip.bg, pointerEvents: 'none' }}>
              <Icon source={example.icon} size={14} color={t.textSecondary} />
            </div>
            <Label color={t.text} size={13} lineHeight={18} weight={600} truncate style={{ pointerEvents: 'none' }}>{example.name}</Label>
            <Label color={t.textSecondary} size={12} lineHeight={16} truncate style={{ pointerEvents: 'none' }}>{timingShort(example.timing)}</Label>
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
  const [running, setRunning] = useState(false)
  const repoState = schedule?.repo ? scheduleRepoState(schedule.repo) : null
  const runnable = !repoState || repoState === 'approved'
  return (
    <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', gap: 8, paddingRight: 8 }}>
      <Label color={t.text} size={13} lineHeight={19.5} weight={500} truncate>{creating ? 'New schedule' : schedule?.name ?? 'Schedules'}</Label>
      <div style={{ flexGrow: 1 }} />
      {creating && <Button testId="schedule-cancel" variant="ghost" onClick={() => setSchedules({ creating: null })}>Cancel</Button>}
      {schedule && !schedule.unavailable && (
        <>
          {/* A shared schedule (#300) pauses, resumes and runs only once this computer approved its current content. */}
          {runnable && <Button testId="schedule-toggle" variant="ghost" onClick={() => void setScheduleEnabled(schedule, !schedule.enabled)}>{schedule.enabled ? 'Pause' : 'Resume'}</Button>}
          {runnable && <Button testId="schedule-run-now" busy={running} onClick={() => { setRunning(true); void runScheduleNow(schedule).finally(() => setRunning(false)) }}>Run now</Button>}
          <Menu
            testId="schedule-more"
            align="end"
            trigger={() => (
              <Tip label="More" side="bottom"><div style={{ display: 'flex' }}><IconButton testId="schedule-more-button" icon={ICONS.ellipsis} label="More" glyph={16} onClick={() => {}} /></div></Tip>
            )}
          >
            <MenuItem id="duplicate" testId="schedule-duplicate" icon={ICONS.copy} label="Duplicate" onSelect={() => void duplicateSchedule(schedule, listedProject(schedule.project_id, schedule.holder, projectCopies()))} />
            {!schedule.repo && <MenuItem id="share" testId="schedule-share" icon={N.folder} label={`Share in ${REPO_SCHEDULES_FILE}`} onSelect={() => void shareSchedule(schedule)} />}
            {/* A shared schedule leaves when its entry leaves the file; once retired, its history can be deleted here. */}
            {(!schedule.repo || repoState === 'retired') && (
              <>
                <MenuSeparator />
                <MenuItem id="delete" testId="schedule-delete" icon={N.trash} label="Delete…" destructive onSelect={() => setSchedules({ deleting: listKey(schedule.holder, schedule.id) })} />
              </>
            )}
          </Menu>
        </>
      )}
    </div>
  )
}

function DeleteSchedule() {
  const id = useSchedules((s) => s.deleting)
  const schedules = useSchedules((s) => s.schedules)
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<string | null>(null)
  if (id && id !== shown) setShown(id)
  const schedule = schedules[id ?? shown ?? '']
  if (!schedule) return null
  return (
    <AlertDialog open={!!id} onOpenChange={(open) => { if (!open) setSchedules({ deleting: null }) }} width={448} testId="delete-schedule">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Delete “${schedule.name}”?`}</AlertDialogTitle>
        <AlertDialogDescription>It stops running and its run history is removed. The threads it started stay.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="delete-schedule-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="delete-schedule-confirm" onClick={() => { void deleteSchedule(listKey(schedule.holder, schedule.id)); openSchedule(null) }}>Delete schedule</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>
  )
}
