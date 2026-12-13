import { rewoundTurnIds, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import { MAX_QUOTE_CHARS } from '../composer/quotes.ts'
import { insertQuoteIntoComposer } from '../composer/store.ts'
import { getPane } from '../state.ts'

// Newest first so a long side chat keeps its latest answer, not the opening prompt.
function* sideMessages(hostId: string, side: ThreadState) {
  const { thread, blocks } = side
  const fork = thread?.forked_from
  if (!side.loaded || !thread || thread.id === hostId || fork?.thread_id !== hostId) return
  if (thread.status === 'running' || thread.status === 'awaiting-approval') return
  let boundary = blocks.length - 1
  while (boundary >= 0 && blocks[boundary]!.kind !== 'forked') boundary--
  const marker = blocks[boundary]
  if (marker?.kind === 'forked') {
    if (marker.sourceThreadId !== hostId || marker.sourceTurnId !== fork.turn_id) return
  } else if (side.nextBeforeSeq == null) return

  // A paged transcript can start after the fork marker. Never include the copied boundary turn.
  const rewound = blocks.some(block => block.kind === 'reverted') ? rewoundTurnIds(blocks) : null
  for (let i = blocks.length - 1; i > boundary; i--) {
    const block = blocks[i]!
    if (block.turnId === fork.turn_id || rewound?.has(block.turnId)) continue
    if (block.kind === 'assistant' && block.origin.kind === 'root' && block.complete) {
      const text = block.text.trim()
      if (text) yield { role: 'Assistant', text, seq: block.seq, paged: boundary < 0 }
    } else if (block.kind === 'user') {
      const text = block.message.parts.filter(part => part.type === 'text').map(part => part.text).join('').trim()
      if (text) yield { role: 'User', text, seq: block.seq, paged: boundary < 0 }
    }
  }
}

export function canShareSideContext(hostId: string, side: ThreadState): boolean {
  return !sideMessages(hostId, side).next().done
}

export function addSideContext(hostId: string, sideId: string, hostPaneId: string, sidePaneId: string): boolean {
  const side = getPane(sidePaneId)
  if (side?.selectedId !== sideId) return false
  return addSideSnapshot(hostId, sideId, hostPaneId, side.open, side.machineId)
}

export function addSideSnapshot(hostId: string, sideId: string, hostPaneId: string, side: ThreadState, machineId?: string): boolean {
  const host = getPane(hostPaneId)
  if (host?.selectedId !== hostId || host.open.thread?.id !== hostId || host.machineId !== machineId || side.thread?.id !== sideId) return false

  const messages: string[] = []
  let remaining = MAX_QUOTE_CHARS, truncated = false, sourceSeq = 0
  for (const { role, text, seq, paged } of sideMessages(hostId, side)) {
    const prefix = `${role}: `
    const available = remaining - prefix.length
    if (text.length > available) {
      truncated = true
      if (messages.length) break
    }
    messages.push(prefix + text.slice(0, available).replace(/[\uD800-\uDBFF]$/, '').trimEnd())
    sourceSeq = seq
    truncated ||= paged
    remaining -= prefix.length + text.length + 2
  }
  if (!messages.length) return false
  return insertQuoteIntoComposer(`thread:${hostId}`, {
    id: `side:${sideId}`, side: { hostId, machineId: host.machineId }, sourceThreadId: sideId, sourceSeq,
    text: messages.reverse().join('\n\n'), truncated, comment: '',
  }, hostPaneId)
}
