// Citation chips: text quoted from an assistant reply, held in the composer
// until it is sent. A chip carries the quoted text, where it came from (the
// thread and the message's sequence), and an optional comment of the user's
// own. On send each quote becomes a clearly attributed text block ahead of
// the user's words — quoted lines are blockquoted and named as the
// assistant's, so quoted content cannot pass as the user's own instruction.

import type { ContentPart, ThreadId } from '../../../../packages/koko-client/src/types.ts'

/** The longest selection a chip keeps; longer selections are capped and say so. */
export const MAX_QUOTE_CHARS = 4000
/** Chips one draft may hold; quoting past this replaces nothing and says why. */
export const MAX_QUOTES = 8

export interface Quote {
  id: string
  text: string
  /** The selection ran past `MAX_QUOTE_CHARS` and was cut. */
  truncated: boolean
  sourceThreadId: ThreadId
  /** The source message's sequence in its thread, for jumping back. */
  sourceSeq: number
  /** The user's own words about this quote; sent after it, outside the blockquote. */
  comment: string
}

export function capQuoteText(text: string): { text: string; truncated: boolean } {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_QUOTE_CHARS) return { text: trimmed, truncated: false }
  return { text: trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd(), truncated: true }
}

export function makeQuote(id: string, selected: string, sourceThreadId: ThreadId, sourceSeq: number): Quote | null {
  const { text, truncated } = capQuoteText(selected)
  if (!text) return null
  return { id, text, truncated, sourceThreadId, sourceSeq, comment: '' }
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
  const lines = quote.text.split('\n').map((line) => `> ${line}`)
  const head = quote.truncated ? "Quoting part of the assistant's earlier reply (selection truncated):" : "Quoting the assistant's earlier reply:"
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
