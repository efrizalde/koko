// Citation chips: text quoted from a message (the assistant's reply or the
// user's own earlier prompt, #290), held in the composer until it is sent. A
// chip carries the quoted text, where it came from (the thread, the
// message's sequence, and whose message it was), and an optional comment of
// the user's own. On send each quote becomes a clearly attributed text block
// ahead of the user's words — quoted lines are blockquoted and named as
// quoted material, so they cannot pass as a fresh instruction.

import type { ContentPart, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { capFileQuoteText, fileQuoteLabel, serializeFileQuote, type FileQuoteSource } from '../../../../packages/koko-client/src/quoteText.ts'

/** The longest selection a chip keeps; longer selections are capped and say so. */
export const MAX_QUOTE_CHARS = 4000
/** Chips one draft may hold; quoting past this replaces nothing and says why. */
export const MAX_QUOTES = 8

export type QuoteRole = 'user' | 'assistant'

export interface Quote {
  id: string
  text: string
  /** Whose message the selection came from. Absent on drafts saved before #290: those are assistant quotes. */
  role?: QuoteRole
  /** A side transcript belongs only to the draft on its parent thread's machine. */
  side?: { hostId: ThreadId; machineId?: string }
  /** A selection carried into a fork must not follow a reused thread ID on another machine. */
  destination?: { threadId: ThreadId; machineId?: string }
  /** The selection ran past `MAX_QUOTE_CHARS` and was cut. */
  truncated: boolean
  sourceThreadId: ThreadId
  /** The source message's sequence in its thread, for jumping back. */
  sourceSeq: number
  /** The user's own words about this quote; sent after it, outside the blockquote. */
  comment: string
  /** A file line quote (#411): the file and range the excerpt came from, instead of a message. */
  file?: FileQuoteSource & { root: 'thread' | 'project' }
}

export function capQuoteText(text: string): { text: string; truncated: boolean } {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_QUOTE_CHARS) return { text: trimmed, truncated: false }
  return { text: trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd(), truncated: true }
}

export function makeQuote(id: string, selected: string, sourceThreadId: ThreadId, sourceSeq: number, role: QuoteRole = 'assistant'): Quote | null {
  const { text, truncated } = capQuoteText(selected)
  if (!text) return null
  return { id, text, role, truncated, sourceThreadId, sourceSeq, comment: '' }
}

/** A selection of file lines as a chip: capped, range kept, no note required. */
export function makeFileQuote(id: string, sourceThreadId: ThreadId, file: FileQuoteSource & { root: 'thread' | 'project' }, selected: string): Quote | null {
  if (!selected.trim()) return null
  const capped = capFileQuoteText(selected, file.startLine, file.endLine)
  if (!capped.text.trim()) return null
  return {
    id, text: capped.text, truncated: capped.truncated, sourceThreadId, sourceSeq: 0, comment: '',
    file: { ...file, endLine: capped.endLine },
  }
}

export function quoteFitsDraft(quote: Quote, threadId?: string, machineId?: string): boolean {
  if (quote.destination && (quote.destination.threadId !== threadId || quote.destination.machineId !== machineId)) return false
  return !quote.side || (quote.side.hostId === threadId && quote.side.machineId === machineId)
}

export function mergeQuote(list: Quote[], quote: Quote): Quote[] {
  const held = list.find(item => item.id === quote.id)
  if (!held) return list.length < MAX_QUOTES ? [...list, quote] : list
  if (!quote.side || (quote.text === held.text && quote.truncated === held.truncated)) return list
  return list.map(item => item === held ? { ...quote, comment: held.comment } : item)
}

/** The chip's source line: whose message, and whether the selection was cut. */
export function quoteSourceLabel(quote: Quote): string {
  const whose = quote.file ? fileQuoteLabel(quote.file) : quote.side ? 'Side chat' : quote.role === 'user' ? 'Your message' : 'Assistant reply'
  return quote.truncated ? `${whose} · truncated` : whose
}

/** The chip's one-line face: the quote's first line, clipped. */
export function quotePreview(text: string, width = 64): string {
  const line = text.split('\n').find((part) => part.trim())?.trim() ?? ''
  return line.length > width ? `${line.slice(0, width - 1)}…` : line
}

/** What Find searches for when a chip jumps back to its source: the first line, one line only. */
export function quoteJumpQuery(text: string): string {
  const line = text.split('\n').find((part) => part.trim())?.trim() ?? ''
  return line.slice(0, 80)
}

/**
 * One quote as it is sent: an attribution line, the quoted text as a
 * blockquote (every line prefixed, so it reads as quoted material however it
 * is rendered), then the user's comment in their own voice.
 */
export function serializeQuote(quote: Quote): string {
  if (quote.file) return serializeFileQuote({ ...quote.file, text: quote.text, truncated: quote.truncated, comment: quote.comment })
  const lines = quote.text.split('\n').map((line) => `> ${line}`)
  const whose = quote.side ? 'the side chat' : quote.role === 'user' ? 'my own earlier message' : "the assistant's earlier reply"
  const head = quote.truncated ? `Quoting part of ${whose} (selection truncated):` : `Quoting ${whose}:`
  const parts = [head, ...lines]
  if (quote.comment.trim()) parts.push('', quote.comment.trim())
  return parts.join('\n')
}

/** The wire parts quotes contribute, ahead of the user's own parts. */
export function quoteParts(quotes: readonly Quote[]): ContentPart[] {
  if (!quotes.length) return []
  return [{ type: 'text', text: quotes.map(serializeQuote).join('\n\n') }]
}

/** Characters quotes add to the message, for the composer's size sense. */
export const quotesLength = (quotes: readonly Quote[]): number => quotes.reduce((sum, quote) => sum + serializeQuote(quote).length, 0)
