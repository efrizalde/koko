import { FREE_CHAT_PROJECT_ID } from '../../../../packages/koko-client/src/types.ts'
import type { ActivitySection } from '../nav/store.ts'
import { buildRows, isFiltering, MAX_PROJECT_THREADS, type Row, type SidebarInput } from './model.ts'

/** The disclosures a reveal has to open, and nothing else. An empty plan
 *  means the row is already listed and only needs scrolling to. */
export interface RevealPlan {
  /** A collapsed project (or Recents) holding the thread. */
  projectId?: string
  /** The closed Older or Snoozed group holding the thread. */
  group?: { kind: 'older' | 'snoozed'; projectId: string }
  /** The thread sits past the project's bounded list. */
  showAllProjectId?: string
  /** The closed Activity section holding the thread. */
  activitySection?: ActivitySection
  /** Ancestors the reader explicitly folded over the thread. */
  ancestors: string[]
}

const isThreadRow = (row: Row, id: string) =>
  (row.kind === 'thread' || row.kind === 'child') && row.thread.id === id

/**
 * Whether the current thread can be revealed in the sidebar as scoped, and
 * what to open to list it. Null means it lives outside the current scope
 * (another machine or space, filtered out, archived, past the Recents
 * bound), so the control stays hidden instead of changing the scope.
 *
 * Scope is judged by the row model itself: build the same rows with every
 * disclosure open, and the thread is in scope exactly when its row appears.
 * The plan then names only the disclosures on its own path that are closed.
 */
export function revealPlan(input: SidebarInput, currentRows: readonly Row[], threadId: string): RevealPlan | null {
  if (currentRows.some((row) => isThreadRow(row, threadId))) return { ancestors: [] }
  const all = (ids: Iterable<string>): Record<string, true> => Object.fromEntries([...ids].map((id) => [id, true as const]))
  const projectIds = input.projects.map((project) => project.id)
  const openRows = buildRows({
    ...input,
    collapsed: {},
    showAll: all(projectIds),
    expanded: all([...input.threads.map((thread) => thread.id), ...Object.keys(input.nav.children)]),
    nav: {
      ...input.nav,
      olderOpen: all(projectIds),
      snoozedOpen: all(projectIds),
      activityCollapsed: { settled: false },
    },
  })
  const at = openRows.findIndex((row) => isThreadRow(row, threadId))
  if (at < 0) return null
  const target = openRows[at] as Extract<Row, { kind: 'thread' | 'child' }>
  // The bell and the filter force projects open and list every match, so a
  // collapsed flag under them is not hiding the row.
  const shown = !!input.nav.attentionFilter || isFiltering(input.nav.filter)
  const plan: RevealPlan = { ancestors: [] }
  let projectId: string | undefined
  let group: RevealPlan['group']
  let listed = 0
  for (let i = 0; i < at; i++) {
    const row = openRows[i]!
    if (row.kind === 'project') { projectId = row.project.id; group = undefined; listed = 0 }
    else if (row.kind === 'recents') { projectId = FREE_CHAT_PROJECT_ID; group = undefined; listed = 0 }
    else if (row.kind === 'section') plan.activitySection = row.section
    else if (row.kind === 'older' || row.kind === 'snoozed') group = { kind: row.kind, projectId: row.projectId }
    else if (row.kind === 'thread' && !group && !plan.activitySection) listed += 1
  }
  if (plan.activitySection) {
    const closed = plan.activitySection === 'settled'
      ? input.nav.activityCollapsed?.settled !== false
      : !!input.nav.activityCollapsed?.[plan.activitySection]
    if (!closed) delete plan.activitySection
  } else if (projectId) {
    if (!shown && input.collapsed[projectId]) plan.projectId = projectId
    if (group) {
      const open = group.kind === 'older' ? input.nav.olderOpen?.[group.projectId] : input.nav.snoozedOpen?.[group.projectId]
      if (!open) plan.group = group
    } else if (!shown && projectId !== FREE_CHAT_PROJECT_ID && !input.showAll[projectId]) {
      // `listed` counts the top-level rows before the target; a child rides
      // on its root's place in that count.
      const place = target.kind === 'thread' ? listed + 1 : listed
      if (place > MAX_PROJECT_THREADS) plan.showAllProjectId = projectId
    }
  }
  const byId = new Map(openRows.flatMap((row) => row.kind === 'thread' || row.kind === 'child' ? [[row.thread.id, row.thread] as const] : []))
  let parent = target.thread.parent_thread_id
  for (let hops = 0; parent && hops < 16; hops++) {
    if (input.expanded[parent] === false) plan.ancestors.push(parent)
    parent = byId.get(parent)?.parent_thread_id
  }
  return plan
}

export const planOpens = (plan: RevealPlan) =>
  !!(plan.projectId || plan.group || plan.showAllProjectId || plan.activitySection || plan.ancestors.length)
