// Transcript density: how much tool activity the transcript shows. One
// per-device choice (`platform/prefs.ts`, never synced), applied the moment
// it changes. Approvals, questions, and errors show in every mode; opening
// Find reveals hidden content so matches are visible (the rows ask Find
// themselves and bypass these filters while it is open).
//
//   all              every tool call, as today
//   hide-successful  a call shows while it runs and stays only if it fails
//   hide-all         no tool calls; failures still appear, and a live turn
//                    keeps its working indicator
//   minimal          hide-all, plus intermediate agent messages: the prompt
//                    and the final reply carry the turn
import { useSyncExternalStore } from 'react'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { readPref, writePref } from '../platform/prefs.ts'
import type { ToolBlock } from './store.ts'
import type { WorkChunk } from '../shared/lib/workChunks.ts'

export type TranscriptDensity = 'all' | 'hide-successful' | 'hide-all' | 'minimal'
export const DENSITY_MODES: readonly TranscriptDensity[] = ['all', 'hide-successful', 'hide-all', 'minimal']
const PREF = 'transcript.density'

export const normalizeDensity = (value: unknown): TranscriptDensity =>
  value === 'hide-successful' || value === 'hide-all' || value === 'minimal' ? value : 'all'

let current: TranscriptDensity = normalizeDensity(readPref<unknown>(PREF, 'all'))
const listeners = new Set<() => void>()
export const transcriptDensity = () => current
export function setTranscriptDensity(mode: TranscriptDensity) {
  if (mode === current) return
  current = mode
  writePref(PREF, mode)
  for (const listener of [...listeners]) listener()
}
export function useTranscriptDensity(): TranscriptDensity {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => current)
}

const taskActive = (status: string) => status === 'pending' || status === 'running' || status === 'waiting' || status === 'stopping'
const taskFailed = (status: string) => status === 'failed' || status === 'interrupted'

type Children = ReadonlyMap<string, ToolBlock[]>

/** Find must open every enclosing disclosure, including the parent of a nested tool. */
export function matchesWork(block: Block, seq: number, children?: Children): boolean {
  return block.seq === seq || (block.kind === 'tool' &&
    !!children?.get(block.call.id)?.some(child => matchesWork(child, seq, children)))
}

/** Whether one work block shows under `mode`. Errors and anything that waits on the reader always show. */
export function memberVisible(block: Block, mode: TranscriptDensity, liveThinkingId: string | null = null, children?: Children): boolean {
  if (mode === 'all') return true
  switch (block.kind) {
    case 'tool':
      if (block.isError || (mode === 'hide-successful' && !block.complete)) return true
      // The branch still has a row if a hidden parent contains a visible child.
      return !!children?.get(block.call.id)?.some(child => memberVisible(child, mode, liveThinkingId, children))
    case 'runtime_task':
      if (taskFailed(block.task.status)) return true
      return mode === 'hide-successful' ? taskActive(block.task.status) : false
    case 'assistant':
      // Reasoning inside a run: an intermediate message, hidden only by minimal. Live reasoning is the working
      // indicator's companion, so it stays while it streams in every mode.
      if (block.id === liveThinkingId) return true
      return mode !== 'minimal'
    default:
      return true
  }
}

/** When a parent is filtered out, show its visible children in its place. */
export function visibleMembers<T extends Block>(blocks: readonly T[], mode: TranscriptDensity, liveThinkingId: string | null = null, children?: Children): (T | ToolBlock)[] {
  if (mode === 'all') return [...blocks]
  const result: (T | ToolBlock)[] = []
  for (const block of blocks) {
    if (memberVisible(block, mode, liveThinkingId)) result.push(block)
    else if (block.kind === 'tool') {
      const nested = children?.get(block.call.id)
      if (nested) result.push(...visibleMembers(nested, mode, liveThinkingId, children))
    }
  }
  return result
}

/** Keep the live row and every tool in place. Revealing thoughts restores their original order. */
export function foldThoughts(members: Block[], liveId: string | null, expanded: boolean) {
  const settled = (block: Block) => block.kind === 'assistant' && !block.text && block.id !== liveId
  const count = members.filter(settled).length
  if (count < 2 || count === members.length) return { rows: members, count: 0 }
  return { rows: expanded ? members : members.filter(block => !settled(block)), count }
}

/** Whether intermediate narration (an assistant message between work) shows: minimal keeps only prompt and final reply. */
export const narrationVisible = (mode: TranscriptDensity) => mode !== 'minimal'

/** Drop empty rows before paging and choosing the last branch. Find reveals its whole run. */
export function visibleChunks(chunks: WorkChunk[], mode: TranscriptDensity, liveThinkingId: string | null, targetSeq?: number, children?: Children) {
  if (mode === 'all') return chunks
  return chunks.filter(chunk => {
    if (chunk.kind === 'single') {
      return chunk.block.kind !== 'assistant' || narrationVisible(mode) || (targetSeq != null && chunk.block.seq === targetSeq)
    }
    if (chunk.kind !== 'run' && chunk.kind !== 'tools') return true
    return chunk.blocks.some(block => (targetSeq != null && matchesWork(block, targetSeq, children)) || memberVisible(block, mode, liveThinkingId, children))
  })
}

/** Whether a block list renders anything at all under `mode` (the "Worked for" fold hides with its contents). */
export function anyVisible(blocks: readonly Block[], mode: TranscriptDensity, liveThinkingId: string | null = null, children?: Children): boolean {
  if (mode === 'all') return blocks.length > 0
  return blocks.some((block) => block.kind === 'assistant' && block.text ? narrationVisible(mode) : memberVisible(block, mode, liveThinkingId, children))
}
