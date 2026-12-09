// The small toolbar a selection in an assistant message raises: one action,
// Quote, which puts the selected text into the thread's composer as a
// citation chip. It floats at the pointer where the selection ended and
// leaves with the selection.
import { useGpuixRequired } from '@gpuix/react'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { insertQuoteIntoComposer } from '../composer/store.ts'
import { makeQuote } from '../composer/quotes.ts'
import { ContextMenu, MenuItem } from '../nav/overlay.tsx'
import { T } from './glyphs.ts'
import { clearQuoteSelection, useQuoteSelection } from './quoteSelection.ts'

export function QuoteToolbar({ threadId }: { threadId: ThreadId }) {
  const selection = useQuoteSelection(threadId)
  const renderer = useGpuixRequired() as { clearSelection?: () => void }
  if (!selection) return null
  const quote = () => {
    const made = makeQuote(crypto.randomUUID(), selection.text, selection.threadId, selection.seq)
    if (made) insertQuoteIntoComposer(`thread:${selection.threadId}`, made)
    renderer.clearSelection?.()
    clearQuoteSelection()
  }
  return (
    <ContextMenu testId="quote-toolbar" at={{ x: selection.x, y: selection.y }} onClose={clearQuoteSelection} width={176}>
      <MenuItem id="quote" testId="quote-selection" label="Quote" icon={T.quote} onSelect={quote} />
    </ContextMenu>
  )
}
