import { readinessGroup } from '../../../../packages/koko-client/src/pullRequests.ts'
import type { Issue, Project, PullRequest } from '../../../../packages/koko-client/src/types.ts'
import { memberName } from '../pulls/list/model.ts'

export type LinkedItem = PullRequest | Issue
export interface LinkedView {
  kind: 'pulls' | 'issues'
  state: 'open' | 'closed' | 'all'
  detail: { number: number; repo?: string } | null
  sort?: LinkedSort
}

/** How the linked pull requests are ordered. `updated` is today's order, and the default. */
export type LinkedSort = 'updated' | 'readiness' | 'blocked' | 'number'
export const LINKED_SORTS: readonly { value: LinkedSort; label: string }[] = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'readiness', label: 'Merge readiness' },
  { value: 'blocked', label: 'Blocked on me' },
  { value: 'number', label: 'Number' },
]
export const linkedSortOf = (view: Partial<LinkedView> | null | undefined): LinkedSort =>
  LINKED_SORTS.some(s => s.value === view?.sort) ? view!.sort! : 'updated'

export function restoreLinkedView(project: Project, saved: Partial<LinkedView> | null): LinkedView {
  const detail = saved?.detail
  const valid = detail && Number.isSafeInteger(detail.number) && detail.number > 0 &&
    (project.kind === 'group' ? project.members?.some(m => m.path === detail.repo && m.status === 'ok') : detail.repo === undefined)
  return {
    kind: saved?.kind === 'issues' ? 'issues' : 'pulls',
    state: saved?.state === 'closed' || saved?.state === 'all' ? saved.state : 'open',
    detail: valid && (saved?.kind === 'issues' || saved?.kind === 'pulls') ? detail : null,
    sort: linkedSortOf(saved),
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

// The pull requests page's readiness order (`READINESS_GROUPS`), merged and closed last.
const READINESS_RANK = { needs_attention: 0, awaiting_review: 1, approved: 2, draft: 3 } as const
// Blocked on me: what only the user can move first (fix it, then merge what is ready),
// then what waits on other people, drafts, and merged or closed last.
const BLOCKED_RANK = { needs_attention: 0, approved: 1, awaiting_review: 2, draft: 3 } as const
const rankOf = (pr: PullRequest, ranks: typeof READINESS_RANK | typeof BLOCKED_RANK) => {
  const group = readinessGroup(pr)
  return group ? ranks[group] : 4
}

/**
 * Order the linked pull requests. A stack (one pull request based on another's head branch, in
 * the same repository) moves as one block in every order, base first inside the block; a block
 * takes the place of its most urgent member, or its lowest number under `number`. `updated`
 * keeps the order given, apart from pulling a scattered stack back together at its first member.
 */
export function sortLinkedPulls(items: readonly PullRequest[], sort: LinkedSort): PullRequest[] {
  const parent = items.map((_, i) => i)
  const find = (i: number): number => parent[i] === i ? i : parent[i] = find(parent[i]!)
  const byHead = new Map<string, number>()
  items.forEach((pr, i) => { if (!byHead.has(`${pr.repo ?? ''}:${pr.head}`)) byHead.set(`${pr.repo ?? ''}:${pr.head}`, i) })
  items.forEach((pr, i) => {
    const below = byHead.get(`${pr.repo ?? ''}:${pr.base}`)
    if (below !== undefined && below !== i) parent[find(i)] = find(below)
  })
  // Depth in the stack: how many listed pull requests sit below this one. A cycle stops at the revisit.
  const depth = items.map((pr, i) => {
    let d = 0, at = i
    const seen = new Set([i])
    for (;;) {
      const below = byHead.get(`${items[at]!.repo ?? ''}:${items[at]!.base}`)
      if (below === undefined || below === at || seen.has(below)) return d
      seen.add(below); at = below; d++
    }
  })
  const blocks = new Map<number, number[]>()
  items.forEach((_, i) => {
    const root = find(i)
    const block = blocks.get(root)
    if (block) block.push(i)
    else blocks.set(root, [i])
  })
  const ordered = [...blocks.values()].map(block => block.sort((a, b) => depth[a]! - depth[b]! || a - b))
  const key = (block: number[]): [number, number] => {
    if (sort === 'number') return [Math.min(...block.map(i => items[i]!.number)), Math.min(...block)]
    if (sort === 'updated') return [Math.min(...block), 0]
    const ranks = sort === 'readiness' ? READINESS_RANK : BLOCKED_RANK
    return [Math.min(...block.map(i => rankOf(items[i]!, ranks))), Math.min(...block)]
  }
  return ordered
    .map(block => ({ block, key: key(block) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1])
    .flatMap(({ block }) => block.map(i => items[i]!))
}
