// Pure formatting, grouping, and extraction helpers for the redesigned Pal Detail sidebar.
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type {
  ApprovalDecision,
  ApprovalRequest,
  Pal,
  Thread,
  ThreadStatus,
} from '../../../../packages/koko-client/src/types.ts'
import { palThreads } from '../../../../packages/koko-client/src/pals.ts'
import type { ListedSchedule } from '../schedules/homes.ts'

export type PalApprovalCategory = 'web' | 'command' | 'computer' | 'file' | 'schedule' | 'general'

export interface PalApprovalItem {
  id: string
  title: string
  description: string
  category: PalApprovalCategory
  outcomeLabel: string
  tone: 'pending' | 'allowed' | 'denied'
  pending: boolean
  at: string
  toolName: string
}

export interface ActivityBucket {
  id: 'active' | 'today' | 'yesterday' | 'earlier'
  label: string
  items: Thread[]
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

const clock24 = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })

/** Compact time for an activity row: `17:17` today, else `Dec 19`. */
export function formatActivityTime(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  if (sameDay(at, now)) return clock24.format(at)
  return shortDate.format(at)
}

/** Short relative age: `Just now`, `14m ago`, `4h ago`, `2d ago`, else `Dec 12`. */
export function formatRelativeAgo(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const diffSec = Math.max(0, Math.floor((now.getTime() - at.getTime()) / 1000))
  if (diffSec < 60) return 'Just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return `${diffHours}h ago`
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 14) return `${diffDays}d ago`
  return shortDate.format(at)
}

/** Studio card stamp: `12.20.26` (MM.DD.YY). */
export function formatStudioDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return '—'
  const mm = String(at.getMonth() + 1).padStart(2, '0')
  const dd = String(at.getDate()).padStart(2, '0')
  const yy = String(at.getFullYear()).slice(-2)
  return `${mm}.${dd}.${yy}`
}

function threadRank(status: ThreadStatus): number {
  if (status === 'awaiting-approval') return 0
  if (status === 'running') return 1
  if (status === 'failed') return 2
  return 3
}

/** Group a Pal's background/delegated threads into Active now, Today, Yesterday, and Earlier. */
export function groupActivityThreads(threads: readonly Thread[], now = new Date()): ActivityBucket[] {
  const active: Thread[] = []
  const today: Thread[] = []
  const yesterday: Thread[] = []
  const earlier: Thread[] = []

  const yest = new Date(now)
  yest.setDate(now.getDate() - 1)

  const sorted = [...threads].sort((a, b) => {
    const rankDiff = threadRank(a.status) - threadRank(b.status)
    if (rankDiff !== 0) return rankDiff
    return (b.updated_at ?? b.created_at ?? '').localeCompare(a.updated_at ?? a.created_at ?? '')
  })

  for (const th of sorted) {
    if (th.status === 'running' || th.status === 'awaiting-approval') {
      active.push(th)
      continue
    }
    const stamp = th.updated_at || th.created_at
    const at = stamp ? new Date(stamp) : null
    if (at && !Number.isNaN(at.getTime())) {
      if (sameDay(at, now)) today.push(th)
      else if (sameDay(at, yest)) yesterday.push(th)
      else earlier.push(th)
    } else {
      earlier.push(th)
    }
  }

  const buckets: ActivityBucket[] = []
  if (active.length) buckets.push({ id: 'active', label: 'Active now', items: active })
  if (today.length) buckets.push({ id: 'today', label: 'Today', items: today })
  if (yesterday.length) buckets.push({ id: 'yesterday', label: 'Yesterday', items: yesterday })
  if (earlier.length) buckets.push({ id: 'earlier', label: 'Earlier', items: earlier })
  return buckets
}

function classifyApproval(toolName: string, summary: string): { category: PalApprovalCategory; title: string } {
  const lower = toolName.toLowerCase()
  const sumLower = summary.toLowerCase()
  if (lower.includes('computer') || lower.includes('desktop') || lower.includes('screen') || lower.includes('click')) {
    return { category: 'computer', title: 'Computer access' }
  }
  if (lower.includes('web') || lower.includes('fetch') || lower.includes('http') || lower.includes('browser') || sumLower.includes('https://') || sumLower.includes('http://')) {
    return { category: 'web', title: 'Web access' }
  }
  if (lower.includes('schedule')) {
    return { category: 'schedule', title: 'Schedule proposal' }
  }
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('command') || lower.includes('terminal') || lower.includes('exec')) {
    return { category: 'command', title: 'Run command' }
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('file') || lower.includes('delete')) {
    return { category: 'file', title: 'File changes' }
  }
  const clean = toolName
    .replace(/^mcp__[^_]+__/, '')
    .replace(/^koko_/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
  const titled = clean ? clean[0]!.toUpperCase() + clean.slice(1) : 'Permission request'
  return { category: 'general', title: titled }
}

function approvalDescription(req: ApprovalRequest): string {
  const summary = (req.summary ?? '').trim()
  if (summary) return summary
  if (req.input && typeof req.input === 'object' && !Array.isArray(req.input)) {
    const obj = req.input as Record<string, unknown>
    for (const key of ['reason', 'command', 'url', 'app', 'description', 'path', 'prompt']) {
      const value = obj[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return req.tool_name
}

function decisionSummary(decision: ApprovalDecision | null, auto?: boolean): { label: string; tone: 'pending' | 'allowed' | 'denied' } {
  if (!decision) return { label: 'Waiting for approval', tone: 'pending' }
  if (auto) return { label: 'Auto-approved', tone: 'allowed' }
  switch (decision.decision) {
    case 'allow_once':
      return { label: 'Allowed once', tone: 'allowed' }
    case 'allow_always':
      return { label: 'Always allowed', tone: 'allowed' }
    case 'submit':
      return { label: 'Approved', tone: 'allowed' }
    case 'deny':
      return { label: 'Denied', tone: 'denied' }
  }
}

/** Build a newest-first, deduplicated list of pending and historical approvals for a Pal thread. */
export function extractPalApprovals(
  pendingApprovals: readonly ApprovalRequest[],
  blocks: readonly Block[],
): PalApprovalItem[] {
  const byId = new Map<string, PalApprovalItem>()

  for (const req of pendingApprovals) {
    const { category, title } = classifyApproval(req.tool_name, req.summary)
    byId.set(req.id, {
      id: req.id,
      title,
      description: approvalDescription(req),
      category,
      outcomeLabel: 'Waiting for approval',
      tone: 'pending',
      pending: true,
      at: req.created_at,
      toolName: req.tool_name,
    })
  }

  for (const block of blocks) {
    if (block.kind !== 'approval') continue
    const req = block.approval
    if (byId.has(req.id)) continue
    const { category, title } = classifyApproval(req.tool_name, req.summary)
    const outcome = decisionSummary(block.decision, block.auto)
    byId.set(req.id, {
      id: req.id,
      title,
      description: approvalDescription(req),
      category,
      outcomeLabel: outcome.label,
      tone: outcome.tone,
      pending: !block.decision,
      at: req.created_at || block.at,
      toolName: req.tool_name,
    })
  }

  return [...byId.values()].sort((a, b) => {
    if (a.pending !== b.pending) return a.pending ? -1 : 1
    return (b.at ?? '').localeCompare(a.at ?? '')
  })
}

/** Schedules owned by or continuing any of this Pal's threads. */
export function matchPalSchedules(
  schedules: readonly ListedSchedule[],
  pal: Pal,
): ListedSchedule[] {
  const threadSet = new Set<string>(palThreads(pal))
  if (pal.canonical_thread_id) threadSet.add(pal.canonical_thread_id)
  if (threadSet.size === 0) return []
  return schedules.filter((schedule) => !!schedule.thread_id && threadSet.has(schedule.thread_id))
}
