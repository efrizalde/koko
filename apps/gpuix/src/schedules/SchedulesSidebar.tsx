// The Schedules list in the thread panel's place (as `tasks/TasksSidebar.tsx`): each schedule with how often it runs, its
// project (and where, when that isn't this computer), that it is paused, or that its last run didn't start. A schedule kept by
// another machine carries that machine's badge; one whose machine is away shows its last copy, marked unavailable.
import { useMemo } from 'react'
import { useApp } from '../state.ts'
import { N } from '../nav/glyphs.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Tip } from '../nav/overlay.tsx'
import { ProjectDot } from '../notes/kit.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { listLine } from './format.ts'
import { useSidebarWidth } from '../shell/layout.ts'
import { useMachines } from '../machines/index.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { listKey, listedProject, viewMachine } from './homes.ts'
import { dismissSuggestion, hideSuggestions, machinesNow, newSchedule, openSchedule, projectCopies, sortedSchedules, useSchedules } from './store.ts'
import { suggestedTemplates, templatePrefill } from './templates.ts'
import { Button } from '../kit/Button.tsx'
import { scheduleRepoState, type ScheduleRepoState } from '../../../../packages/koko-client/src/types.ts'
import { A } from '../motion/actionGlyphs.ts'

/** A shared schedule's line (#300) while it can't run here: what it waits on, instead of when it runs. */
const REPO_LINE: Partial<Record<ScheduleRepoState, { text: string; tone: 'danger' | 'muted' }>> = {
  pending: { text: 'Shared in the repository · Needs your approval', tone: 'muted' },
  changed: { text: 'Shared schedule changed · Needs your approval', tone: 'muted' },
  invalid: { text: 'Shared schedule can’t be read', tone: 'danger' },
  retired: { text: 'Removed from the repository', tone: 'muted' },
}

/** The scratch project chats without one belong to: a schedule there names no project. */
const NO_PROJECT = '00000000-0000-0000-0000-000000000000'

export function SchedulesSidebar() {
  const t = useTheme()
  const map = useSchedules((s) => s.schedules)
  const openId = useSchedules((s) => s.openId)
  const creating = useSchedules((s) => s.creating)
  const repoProblems = useSchedules((s) => s.repoProblems)
  const projects = useApp((s) => s.projects)
  const schedules = useMemo(() => sortedSchedules(map), [map])
  const machines = useMachines()
  const here = machinesNow()
  const copies = useMemo(() => projectCopies(), [projects, machines])
  // The second line is cut at a word: the row's text column (panel less 16 + 16 padding, the dot and its gap) over the width
  // of an average 12 px character. The label's own ellipsis stays as the fallback.
  const lineChars = Math.floor((useSidebarWidth() - 57) / 6.4)
  return (
    <div testId="schedules-sidebar" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 48, paddingLeft: 16, paddingRight: 10, gap: 8 }}>
        <Label color={t.text} size={15} weight={600} style={{ flexGrow: 1 }}>
          Schedules
        </Label>
        <Tip label="New schedule" side="bottom">
          <div style={{ display: 'flex', flexShrink: 0 }}><IconButton testId="schedule-new" icon={A.newSchedule} label="New schedule" glyph={16} onClick={() => newSchedule()} /></div>
        </Tip>
      </div>
      {repoProblems.map((unreadable) => (
        <div key={`${unreadable.project_id}:${unreadable.file}`} style={{ paddingLeft: 8, paddingRight: 8 }}>
          <ProblemRow
            flush
            testId={`schedules-repo-problem-${unreadable.project_id}`}
            title={`${projects.find((p) => p.id === unreadable.project_id)?.name ?? 'A project'}’s shared schedules can’t be read`}
            body={`Fix ${unreadable.file} to see them again.`}
            detail={unreadable.message}
          />
        </div>
      ))}
      <virtual-list style={{ flexGrow: 1, minHeight: 0, width: '100%' }}>
        {creating && (
          <div key="new" style={{ paddingLeft: 8, paddingRight: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9, height: 44, paddingLeft: 8, paddingRight: 8, borderRadius: 7, backgroundColor: ink(t, 0.075) }}>
              <div style={{ width: 16 }} />
              <Label color={t.textSecondary} size={13} truncate>New schedule</Label>
            </div>
          </div>
        )}
        {schedules.map((listed) => {
          const key = listKey(listed.holder, listed.id)
          const holder = listed.holder ? machines.find((row) => row.machineId === listed.holder) : undefined
          // Runs on as this window says it: a schedule fedora keeps for itself runs on fedora.
          // The badge already names the machine that keeps it, so a schedule that runs there doesn't say it again.
          const view = listed.holder ? viewMachine(listed.machine, listed.holder, here, (id) => machines.find((row) => row.machineId === id)?.name) : listed.machine
          const schedule = { ...listed, machine: view.kind === 'fixed' && view.machine_id === listed.holder ? { kind: 'home' as const } : view }
          const projectId = listedProject(listed.project_id, listed.holder, copies)
          const project = projectId === NO_PROJECT ? undefined : projects.find((p) => p.id === projectId)
          const selected = key === openId && !creating
          return (
            <div key={key} style={{ paddingLeft: 8, paddingRight: 8 }}>
              <div
                testId={`schedule-row-${listed.id}`}
                onClick={() => openSchedule(key)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  height: 44,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 7,
                  cursor: 'pointer',
                  backgroundColor: selected ? ink(t, 0.075) : 'transparent',
                  hover: { backgroundColor: ink(t, selected ? 0.075 : 0.04) },
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'center', width: 16, pointerEvents: 'none' }}><ProjectDot projectId={project?.id ?? null} /></div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0, pointerEvents: 'none' }}>
                  <Label color={schedule.enabled && !listed.unavailable ? t.text : t.textSecondary} size={13} lineHeight={18} truncate>{schedule.name}</Label>
                  {(() => {
                    const machine = schedule.machine.kind === 'fixed' ? machines.find((row) => row.machineId === (schedule.machine as { machine_id: string }).machine_id)?.name : undefined
                    const away = listed.unavailable ? holder?.name ?? 'its computer' : undefined
                    const repo = listed.repo ? REPO_LINE[scheduleRepoState(listed.repo)] : undefined
                    const line = repo ?? listLine(schedule, { machine, project: project?.name, away }, lineChars - (holder ? 3 : 0))
                    return <Label color={line.tone === 'danger' ? t.red : t.textTertiary} size={12} lineHeight={16} truncate>{line.text}</Label>
                  })()}
                </div>
                {holder && <div style={{ display: 'flex', flexShrink: 0, opacity: listed.unavailable ? 0.5 : 1 }}><MachineBadge glyph={holder.glyph} name={holder.name} testId={`schedule-machine-${listed.id}`} /></div>}
              </div>
            </div>
          )
        })}
      </virtual-list>
      <Suggested />
    </div>
  )
}

/**
 * Suggested automations (#301), beside the starter templates on the page: templates with no schedule like
 * them yet. Draws nothing while the list is loading, failed, hidden with "Not now", or empty. Accepting one
 * opens the same prefilled, unsaved editor a manually started schedule uses; Dismiss keeps it away for good.
 */
function Suggested() {
  const t = useTheme()
  const loaded = useSchedules((s) => s.loaded)
  const failed = useSchedules((s) => !!s.error)
  const hidden = useSchedules((s) => s.suggestionsHidden)
  const dismissed = useSchedules((s) => s.dismissedSuggestions)
  const map = useSchedules((s) => s.schedules)
  const suggestions = useMemo(
    () =>
      hidden
        ? []
        : suggestedTemplates({ loaded, failed, scheduleNames: Object.values(map).map((s) => s.name), dismissed: new Set(dismissed) }),
    [hidden, loaded, failed, map, dismissed],
  )
  if (!suggestions.length) return null
  return (
    <div testId="schedules-suggested" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 8, paddingRight: 8, paddingBottom: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 8, paddingRight: 2, paddingTop: 10, paddingBottom: 4 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16} weight={600} style={{ flexGrow: 1 }}>Suggested</Label>
        <Button testId="schedules-suggested-not-now" variant="ghost" size="sm" onClick={hideSuggestions}>Not now</Button>
      </div>
      {suggestions.map((template) => {
        const start = () => {
          const prefill = templatePrefill(template)
          newSchedule(prefill.prompt, null, { name: prefill.name, timing: prefill.timing })
        }
        return (
          <div
            key={template.id}
            style={{ display: 'flex', alignItems: 'center', gap: 9, minHeight: 44, paddingLeft: 8, paddingRight: 2, borderRadius: 7, hover: { backgroundColor: ink(t, 0.04) } }}
          >
            <div
              testId={`schedules-suggested-${template.id}`}
              role="button"
              tabIndex={0}
              aria-label={`Suggested schedule: ${template.name}`}
              onClick={start}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') start() }}
              style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0, cursor: 'pointer' }}
            >
              <Label color={t.text} size={13} lineHeight={18} truncate style={{ pointerEvents: 'none' }}>{template.name}</Label>
              <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ pointerEvents: 'none' }}>{template.blurb}</Label>
            </div>
            <Tip label="Dismiss" side="bottom">
              <div style={{ display: 'flex', flexShrink: 0 }}>
                <IconButton
                  testId={`schedules-suggested-dismiss-${template.id}`}
                  icon={A.dismissTemplate}
                  label={`Dismiss ${template.name}`}
                  glyph={14}
                  onClick={() => dismissSuggestion(template.id)}
                />
              </div>
            </Tip>
          </div>
        )
      })}
    </div>
  )
}
