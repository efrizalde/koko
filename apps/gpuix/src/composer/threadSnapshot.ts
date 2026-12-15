// A readable transcript snapshot of a thread whose machine is away, attached
// as a file when the thread is dropped on a composer (a live chip would not
// resolve for the agent). Plain Markdown: who said what, tool work named.
import { partToken } from '../../../../packages/koko-client/src/composerTokens.ts'
import { threadAgentLabel } from '../../../../packages/koko-client/src/threadReferences.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

/** Snapshots stay attachable: past this, the tail is kept and the cut is named. */
const SNAPSHOT_MAX_CHARS = 240_000

/** Rows asked for per history page while collecting a snapshot. */
export const SNAPSHOT_PAGE_ROWS = 500
/** A peer that keeps handing back cursors forever must not page forever:
 *  past this many pages the snapshot fails instead of attaching a partial. */
export const SNAPSHOT_MAX_PAGES = 1000

function userText(block: Extract<Block, { kind: 'user' }>): string {
  const parts: string[] = []
  for (const part of block.message.parts) {
    if (part.type === 'text') parts.push(part.text)
    else if (part.type === 'attachment') parts.push(`[attachment: ${part.name}]`)
    else if (part.type === 'image' || part.type === 'media') parts.push('[image]')
    else {
      const token = partToken(part)
      if (token) parts.push(token)
    }
  }
  return parts.join('').trim()
}

function snapshotHeader(thread: Thread, machineName: string | null): string[] {
  return [
    `# ${thread.title || 'Untitled thread'}`,
    '',
    `Agent: ${threadAgentLabel(thread)}`,
    `Folder: ${thread.cwd}`,
    ...(machineName ? [`Machine: ${machineName} (away when this snapshot was taken)`] : []),
    '',
  ]
}

/** One page of blocks as Markdown, or '' when the page says nothing. */
function snapshotSegment(blocks: readonly Block[]): string {
  const lines: string[] = []
  for (const block of blocks) {
    switch (block.kind) {
      case 'user': {
        const text = userText(block)
        if (text) lines.push('## You', '', text, '')
        break
      }
      case 'assistant': {
        const text = block.text.trim()
        if (text) lines.push('## Agent', '', text, '')
        break
      }
      case 'tool': {
        const name = block.call?.name
        if (name) lines.push(`[Tool: ${name}]`, '')
        break
      }
      case 'notice': {
        const text = block.text.trim()
        if (text) lines.push(text, '')
        break
      }
      case 'pull_request': {
        lines.push(`[Pull request #${block.link.number}: ${block.link.url}]`, '')
        break
      }
      default:
        break
    }
  }
  return lines.join('\n')
}

function capSnapshot(text: string): string {
  if (text.length <= SNAPSHOT_MAX_CHARS) return text
  return `${text.slice(0, SNAPSHOT_MAX_CHARS)}\n\n[Snapshot truncated: the thread continues past this point.]\n`
}

/** The snapshot file's text: a header naming the thread, then the conversation. */
export function threadSnapshotMarkdown(thread: Thread, blocks: readonly Block[], machineName: string | null): string {
  const segment = snapshotSegment(blocks)
  const header = snapshotHeader(thread, machineName).join('\n')
  return capSnapshot(segment ? `${header}\n${segment}` : header)
}

/** One history page for `collectThreadSnapshotMarkdown`: its blocks and the
 *  cursor to the next older page. `nextBeforeSeq` is `null` at the start of
 *  the thread; `undefined` means the peer did not say, which only counts as
 *  the start when the page came back short of a full page. */
/** A history that cannot be paged to its beginning; `userText` is the
 *  sentence the composer shows, and nothing is attached. */
export class SnapshotHistoryError extends Error {
  readonly userText: string
  constructor(userText: string) {
    super(userText)
    this.userText = userText
  }
}

export interface SnapshotHistoryPage {
  blocks: readonly Block[]
  nextBeforeSeq: number | null | undefined
  rowCount?: number
}

/**
 * The whole conversation as snapshot Markdown, paging backward by cursor
 * until the first message is collected. A trimmed first page (the newest
 * rows only, with a cursor to the rest) must not become a snapshot with no
 * beginning, so every page is fetched; only its rendered Markdown segment
 * is kept, never the accumulated history rows. A missing, repeated, or
 * non-progressing cursor, or more pages than `SNAPSHOT_MAX_PAGES`, rejects:
 * the caller attaches nothing rather than a silently partial snapshot.
 * Resolves `null` when the thread has no blocks at all.
 */
export async function collectThreadSnapshotMarkdown(
  thread: Thread,
  machineName: string | null,
  fetchPage: (beforeSeq: number | null) => Promise<SnapshotHistoryPage>,
): Promise<string | null> {
  const segments: string[] = []
  const seenBlocks = new Set<string>()
  const seenCursors = new Set<number>()
  let cursor: number | null = null
  let blocks = 0
  for (let page = 0; ; page++) {
    if (page >= SNAPSHOT_MAX_PAGES) {
      throw new SnapshotHistoryError(`“${thread.title || 'Untitled thread'}” has more history than a snapshot can page through, so nothing was attached.`)
    }
    const current = await fetchPage(cursor)
    let next = current.nextBeforeSeq
    if (next === undefined) {
      if ((current.rowCount ?? current.blocks.length) >= SNAPSHOT_PAGE_ROWS) {
        throw new SnapshotHistoryError(`The history of “${thread.title || 'Untitled thread'}” came back trimmed without a cursor to its beginning, so nothing was attached.`)
      }
      next = null
    }
    if (next !== null && (!Number.isInteger(next) || next <= 0 || (cursor !== null && next >= cursor) || seenCursors.has(next))) {
      throw new SnapshotHistoryError(`The history of “${thread.title || 'Untitled thread'}” did not page back cleanly, so nothing was attached.`)
    }
    // Rows outside this page's window are duplicates of another page's: the
    // first page also carries unfinished older rows, and a boundary row can
    // repeat. They are collected with the page they belong to, once.
    const kept = current.blocks
      .filter((block) => (cursor === null || block.seq < cursor) && (next === null || block.seq >= next))
      .sort((a, b) => a.seq - b.seq)
      .filter((block) => {
        const key = `${block.kind}:${block.id}`
        if (seenBlocks.has(key)) return false
        seenBlocks.add(key)
        return true
      })
    blocks += kept.length
    const segment = snapshotSegment(kept)
    if (segment) segments.push(segment)
    if (next === null) break
    seenCursors.add(next)
    cursor = next
  }
  if (!blocks) return null
  const header = snapshotHeader(thread, machineName).join('\n')
  const body = segments.reverse().join('\n')
  return capSnapshot(body ? `${header}\n${body}` : header)
}

/** `thread-fix-login-snapshot.md`, numbered past names already attached. */
export function threadSnapshotName(thread: Thread, taken: readonly string[]): string {
  const slug = (thread.title || 'thread')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  const base = `thread-${slug || 'thread'}-snapshot`
  let name = `${base}.md`
  let index = 2
  while (taken.includes(name)) name = `${base}-${index++}.md`
  return name
}
