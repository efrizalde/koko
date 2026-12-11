// The sidebar's visible rows, rebuilt from the stores with the same inputs `Sidebar.tsx` passes to `buildRows`.
// Send-and-advance (`composer/sendAdvance.ts`) reads the next thread from here, so "next in sidebar order" means
// the order on screen, machine filter, text and attention filters, collapsed projects, and expanded lists included.
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { machineHub, machineRows } from '../machines/index.ts'
import { getNav } from '../nav/store.ts'
import { currentSpaceId } from '../spaces/current.ts'
import { getSpaces } from '../spaces/store.ts'
import { getState, goneCopiesOf, machinesOfProject } from '../state.ts'
import { filterByMachine } from './MachineFilter.tsx'
import { buildRows, type Row } from './model.ts'

/** The rows the thread panel shows now, in display order. */
export function visibleSidebarRows(): Row[] {
  const state = getState()
  const nav = getNav()
  const machines = machineRows(machineHub())
  // The "All machines" filter: a machine that is gone counts as all (`Sidebar.tsx`).
  const machineFilter = nav.machineFilter && machines.some((machine) => machine.machineId === nav.machineFilter) ? nav.machineFilter : null
  const { projects, threads } = filterByMachine(state.projects, state.threads, machineFilter, machineHub().localMachineId, machinesOfProject, isFreeChatProject)
  const onHome = nav.page === 'home'
  const spaceId = currentSpaceId()
  const spaces = getSpaces().spaces
  const space = spaces.find((s) => s.id === spaceId) ?? null
  return buildRows({
    projects,
    threads,
    selectedId: onHome ? state.selectedId : null,
    draft: onHome && !state.selectedId ? state.draft : null,
    collapsed: state.collapsed,
    showAll: nav.sidebarShowAll,
    omitted: state.omitted,
    expanded: nav.sidebarExpanded,
    nav: {
      children: nav.children,
      activity: nav.activity,
      unread: nav.unread,
      dismissed: nav.dismissed,
      filter: nav.filter,
      attentionFilter: nav.attentionFilter,
      projectOrder: nav.projectOrder,
      composerDrafts: nav.composerDrafts,
      attentionDismissals: nav.attentionDismissals,
      olderOpen: nav.olderOpen,
    },
    archivedCounts: state.archivedCounts,
    goneCopies: goneCopiesOf,
    now: Date.now(),
    space: { id: space?.id ?? null, name: space && spaces.length >= 2 ? space.name : null, count: spaces.length },
  })
}
