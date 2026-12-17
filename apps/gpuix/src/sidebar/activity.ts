import { isChildWorking } from '../../../../packages/koko-client/src/delegations.ts'
import { inOlder } from '../../../../packages/koko-client/src/older.ts'
import { newestMentionAtByGroup } from '../../../../packages/koko-client/src/mentionReminders.ts'
import { compareSnoozed, isSnoozed } from '../../../../packages/koko-client/src/snooze.ts'
import { visibleSubagentThreads } from '../../../../packages/koko-client/src/subagents.ts'
import { nestedThreadRows } from '../../../../packages/koko-client/src/threadRows.ts'
import { FREE_CHAT_PROJECT_ID, isFreeChatProject, type Thread } from '../../../../packages/koko-client/src/types.ts'
import type { StateThread } from '../state.ts'
import type { ActivitySection } from '../nav/store.ts'
import type { Row, SidebarInput } from './model.ts'
import { frameRows } from './cards.ts'

export const settlementKey = (thread: StateThread) => thread.machineId ? `${thread.machineId}:${thread.id}` : thread.id

/** Opening Settled lasts only for this visit to Activity. */
export function rememberedActivitySections(collapsed: Partial<Record<ActivitySection, boolean>>) {
  if (collapsed.settled === undefined) return collapsed
  const { settled, ...remembered } = collapsed
  return remembered
}

export function activityRows(input: SidebarInput, shown: ReadonlySet<string> | null, dismissed: ReadonlySet<string>): Row[] {
  const { nav, now, selectedId } = input
  const projects = new Map(input.projects.filter(p => !input.space?.id || p.space_id === input.space.id).map(p => [p.id, p]))
  // Attach each visible child only to its own root; never promote filtered subtrees.
  const children = visibleSubagentThreads(Object.values(nav.children), { selectedId, dismissed, now })
  const byId = new Map(children.map(child => [child.id, child]))
  const descendants = new Map<string, Thread[]>()
  const busy = new Set<string>()
  for (const child of children) {
    let root = child.parent_thread_id
    for (let i = 0; root && byId.has(root) && i < 16; i++) root = byId.get(root)!.parent_thread_id
    if (!root || byId.has(root)) continue
    const list = descendants.get(root)
    if (list) list.push(child)
    else descendants.set(root, [child])
    if (isChildWorking(child)) busy.add(root)
  }

  const sections: Record<ActivitySection, Thread[]> = { pinned: [], active: [], working: [], snoozed: [], settled: [] }
  const mentions = newestMentionAtByGroup(nav.mentionReminders ?? [])
  const signals = { unread: nav.unread, pending: nav.pending, attentionDismissals: nav.attentionDismissals, mentions, now }
  const settledOpen = nav.activityCollapsed?.settled === false
  const settledAt = settledOpen ? new Map<string, number>() : null
  for (const thread of input.threads) {
    const { id, status } = thread
    if (status === 'archived' || (shown && !shown.has(id))) continue
    if (!isFreeChatProject(thread.project_id) && !projects.has(thread.project_id)) continue
    const blocked = status === 'awaiting-approval' || !!nav.pending?.[id] || (status === 'failed' && (busy.has(id) || !!nav.activity[id]))
    // Snoozed threads leave every active section for their own; a blocked one
    // stays active, since it wakes for the request and must never wait silently.
    // A group holding an unseen personal mention wakes the same way (#443): the
    // mention persists until seen or dismissed, so no fold may bury it.
    if (isSnoozed(thread, input.now) && status !== 'awaiting-approval' && !nav.pending?.[id] && !mentions[id]) sections.snoozed.push(thread)
    else if (thread.pinned) sections.pinned.push(thread)
    else if (blocked) sections.active.push(thread)
    else if (status === 'running' || nav.activity[id] || busy.has(id)) sections.working.push(thread)
    else {
      const mark = nav.settled?.[settlementKey(thread)]
      const manual = mark && mark.seq === thread.last_seq && !nav.unread[id] && !mentions[id] && !nav.attentionFilter
      if (manual || (!thread.coordinator_project_id && inOlder(thread, signals))) {
        settledAt?.set(id, manual ? mark.at : Date.parse(thread.older_at!))
        sections.settled.push(thread)
      } else sections.active.push(thread)
    }
  }
  if (settledAt) sections.settled.sort((a, b) => settledAt.get(b.id)! - settledAt.get(a.id)!)
  // Unseen mentions lead Active, newest mention first; the rest keep their order.
  sections.active.sort((a, b) => (mentions[b.id] ?? '').localeCompare(mentions[a.id] ?? ''))
  const omittedRows: Extract<Row, { kind: 'more' }>[] = []
  let omittedCount = 0
  if (!shown) for (const [projectId, count] of Object.entries(input.omitted ?? {})) {
    const projectName = projectId === FREE_CHAT_PROJECT_ID ? 'Free chat' : projects.get(projectId)?.name
    if (count > 0 && projectName) {
      omittedCount += count
      omittedRows.push({ kind: 'more', key: `${projectId}:older-more`, projectId, projectName, count, showAll: false, older: true })
    }
  }
  const rows: Row[] = []
  sections.snoozed.sort(compareSnoozed)
  for (const section of ['pinned', 'active', 'working', 'snoozed', 'settled'] as const) {
    const threads = sections[section]
    const more = section === 'settled' ? omittedRows : []
    const count = threads.length + (section === 'settled' ? omittedCount : 0)
    if (!count) continue
    const open = section === 'settled' ? settledOpen : !nav.activityCollapsed?.[section]
    rows.push({ kind: 'section', key: `activity:${section}`, section, count, open, first: rows.length === 0 })
    if (!open) continue
    const start = rows.length
    for (const thread of threads) {
      const project = projects.get(thread.project_id) ?? null
      const projectName = (thread as { ownProjectName?: string }).ownProjectName
      const kids = descendants.get(thread.id)
      const canSettle = section !== 'snoozed' && !mentions[thread.id] && thread.status !== 'running' && thread.status !== 'awaiting-approval' && !nav.pending?.[thread.id] && !nav.activity[thread.id] && !busy.has(thread.id)
      const settle = section === 'settled' ? 'reopen' : canSettle ? 'settle' : undefined
      if (!kids) {
        rows.push({ kind: 'thread', key: thread.id, thread, depth: 0, childCount: 0, childrenOpen: false, nested: false, activityProject: project, ...(projectName ? { activityProjectName: projectName } : {}), settle })
        continue
      }
      for (const item of nestedThreadRows([thread, ...kids], input.expanded, selectedId ?? undefined, () => true)) {
        const row = { key: item.thread.id, thread: item.thread, depth: item.depth, childCount: item.childCount, childrenOpen: item.open }
        if (item.thread === thread) rows.push({ kind: 'thread', ...row, nested: true, activityProject: project, ...(projectName ? { activityProjectName: projectName } : {}), settle })
        else rows.push({ kind: 'child', ...row, settled: section === 'settled' })
      }
    }
    for (const row of more) rows.push(row)
    frameRows(rows, start)
  }
  return rows
}
