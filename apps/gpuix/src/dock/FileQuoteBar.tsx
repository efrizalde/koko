// The floating bar over a file line selection (#411): Quote drops a citation
// chip naming the file and range into the thread's composer (no note
// required); Comment opens a note field first and attaches the note to the
// chip. It floats at the pointer like the transcript selection bar and never
// takes the editor's selection away until an action is chosen.
import { useState } from 'react'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { fileQuoteLabel } from '../../../../packages/koko-client/src/quoteText.ts'
import { PopupLayer, popoverStyle } from '../composer/Menu.tsx'
import { makeFileQuote } from '../composer/quotes.ts'
import { insertQuoteIntoComposer } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { toast } from '../shell/toasts.tsx'
import { CommentAdd01Icon } from '@hugeicons/core-free-icons'
import { glyph } from '../icons.tsx'
import { T } from '../transcript/glyphs.ts'
const COMMENT_ADD = glyph(CommentAdd01Icon)
import { Label, useTheme } from '../ui.tsx'
import { A } from '../motion/actionGlyphs.ts'

export interface FileLineSelection {
  path: string
  root: 'thread' | 'project'
  startLine: number
  endLine: number
  /** The selected lines, whole lines as shown. */
  text: string
  x: number
  y: number
}

export function FileQuoteBar({ selection, threadId, onClose }: {
  selection: FileLineSelection
  threadId: ThreadId
  onClose: () => void
}) {
  const t = useTheme()
  const [commenting, setCommenting] = useState(false)
  const [note, setNote] = useState('')
  const label = fileQuoteLabel(selection)
  const quote = (comment: string) => {
    const chip = makeFileQuote(crypto.randomUUID(), threadId, selection, selection.text)
    onClose()
    if (!chip) return
    chip.comment = comment.trim()
    insertQuoteIntoComposer(`thread:${threadId}`, chip)
    toast(`Quoted ${fileQuoteLabel(chip.file!)}${chip.truncated ? ' (truncated)' : ''} in the draft`)
  }
  return (
    <PopupLayer
      testId="file-quote-bar"
      position={{ x: selection.x, y: selection.y - 8 }}
      anchor="bottomCenter"
      fit="switch"
      onMouseDownOutside={(event: { button?: number; isRightClick?: boolean }) => {
        if (!event?.isRightClick && event?.button !== 2) onClose()
      }}
      style={{ ...popoverStyle(t), padding: 4 }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: commenting ? 300 : undefined }}>
        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <Label color={t.textTertiary} size={11.5} lineHeight={16} truncate style={{ paddingLeft: 6, paddingRight: 4, maxWidth: 220 }}>{label}</Label>
          <Button variant="ghost" size="sm" testId="file-quote" icon={A.quoteFile} motion="quoteFile" label="Quote" onClick={() => quote('')}>Quote</Button>
          <Button variant="ghost" size="sm" testId="file-quote-comment" icon={COMMENT_ADD} motion="commentFile" label="Comment" onClick={() => setCommenting(!commenting)}>Comment</Button>
        </div>
        {commenting && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 6, paddingRight: 6, paddingBottom: 4 }}>
            <TextField
              testId="file-quote-note"
              label="Comment on these lines"
              placeholder="Your comment on these lines…"
              value={note}
              onChange={setNote}
              onSubmit={() => quote(note)}
              autoFocus
              width="100%"
            />
            <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'flex-end', gap: 6 }}>
              <Button variant="ghost" size="sm" testId="file-quote-cancel" onClick={onClose}>Cancel</Button>
              <Button variant="primary" size="sm" testId="file-quote-add" kbd="↵" onClick={() => quote(note)}>Add</Button>
            </div>
          </div>
        )}
      </div>
    </PopupLayer>
  )
}
