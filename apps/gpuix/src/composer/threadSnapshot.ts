// A readable transcript snapshot of a thread whose machine is away, attached
// as a file when the thread is dropped on a composer (a live chip would not
// resolve for the agent). Plain Markdown: who said what, tool work named.
import { partToken } from '../../../../packages/koko-client/src/composerTokens.ts'
import { threadAgentLabel } from '../../../../packages/koko-client/src/threadReferences.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

/** Snapshots stay attachable: past this, the tail is kept and the cut is named. */
const SNAPSHOT_MAX_CHARS = 240_000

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

/** The snapshot file's text: a header naming the thread, then the conversation. */
export function threadSnapshotMarkdown(thread: Thread, blocks: readonly Block[], machineName: string | null): string {
  const lines: string[] = [
    `# ${thread.title || 'Untitled thread'}`,
    '',
    `Agent: ${threadAgentLabel(thread)}`,
    `Folder: ${thread.cwd}`,
    ...(machineName ? [`Machine: ${machineName} (away when this snapshot was taken)`] : []),
    '',
  ]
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
  const text = lines.join('\n')
  if (text.length <= SNAPSHOT_MAX_CHARS) return text
  return `${text.slice(0, SNAPSHOT_MAX_CHARS)}\n\n[Snapshot truncated: the thread continues past this point.]\n`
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
