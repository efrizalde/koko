import type { Issue, Project, PullRequest } from '../../../../packages/koko-client/src/types.ts'
import { memberName } from '../pulls/list/model.ts'

export type LinkedItem = PullRequest | Issue
export interface LinkedView {
  kind: 'pulls' | 'issues'
  state: 'open' | 'closed' | 'all'
  detail: { number: number; repo?: string } | null
}

export function restoreLinkedView(project: Project, saved: Partial<LinkedView> | null): LinkedView {
  const detail = saved?.detail
  const valid = detail && Number.isSafeInteger(detail.number) && detail.number > 0 &&
    (project.kind === 'group' ? project.members?.some(m => m.path === detail.repo && m.status === 'ok') : detail.repo === undefined)
  return {
    kind: saved?.kind === 'issues' ? 'issues' : 'pulls',
    state: saved?.state === 'closed' || saved?.state === 'all' ? saved.state : 'open',
    detail: valid && (saved?.kind === 'issues' || saved?.kind === 'pulls') ? detail : null,
  }
}

export const linkedItemKey = (item: LinkedItem) => `${item.repo ?? ''}:${item.number}`

export function appendLinkedIssues(held: LinkedItem[], incoming: Issue[]) {
  const seen = new Set(held.map(linkedItemKey))
  return held.concat(incoming.filter(issue => !seen.has(linkedItemKey(issue))))
}

export function matchingLinkedItems(project: Project, items: LinkedItem[], query: string) {
  const q = query.trim().toLowerCase()
  if (!q) return items
  if (/^[#!]\d+$/.test(q)) return items.filter(item => item.number === Number(q.slice(1)))
  return items.filter(item => item.title.toLowerCase().includes(q) || String(item.number).includes(q) ||
    item.author.toLowerCase().includes(q) || memberName(project, item.repo)?.toLowerCase().includes(q) ||
    ('head' in item ? item.head.toLowerCase().includes(q) : item.labels?.some(l => l.name.toLowerCase().includes(q))))
}
