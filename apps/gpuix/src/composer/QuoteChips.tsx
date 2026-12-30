// Citation chips above the composer editor: one row per quote, in the
// attachment tiles' grammar. The row's face is the quote's first line and
// where it came from; clicking it jumps back to the source passage (Find
// opens on the quote's first line, which scrolls and washes it). The comment
// field opens under the row and holds the user's own words about the quote.
import { useState } from 'react'
import { openFind, setFindQuery } from '../find/store.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { isPrimary } from '../platform/keys.ts'
import { TextField } from '../kit/Field.tsx'
import { T } from '../transcript/glyphs.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { G } from './glyphs.ts'
import { quoteJumpQuery, quotePreview, quoteSourceLabel, type Quote } from './quotes.ts'
import { openTab } from '../tabs/open.ts'
import { A } from '../motion/actionGlyphs.ts'

export function QuoteChips({ quotes, paneId, onComment, onRemove, onSend }: {
  quotes: readonly Quote[]
  paneId: string
  onComment: (id: string, comment: string) => void
  onRemove: (id: string) => void
  /** Send the composer from the comment editor (⌘/Ctrl+Enter, or its Send button). Absent where there is no composer to send. */
  onSend?: () => void
}) {
  const [editing, setEditing] = useState<string | null>(null)
  if (!quotes.length) return null
  return (
    <div testId="quote-chips" style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingBottom: 8 }}>
      {quotes.map((quote) => (
        <QuoteChip
          key={quote.id}
          quote={quote}
          paneId={paneId}
          editing={editing === quote.id}
          onEdit={() => setEditing(editing === quote.id ? null : quote.id)}
          onComment={(comment) => onComment(quote.id, comment)}
          onRemove={() => onRemove(quote.id)}
          onSend={onSend ? () => { setEditing(null); onSend() } : undefined}
        />
      ))}
    </div>
  )
}

function QuoteChip({ quote, paneId, editing, onEdit, onComment, onRemove, onSend }: {
  quote: Quote
  paneId: string
  editing: boolean
  onEdit: () => void
  onComment: (comment: string) => void
  onRemove: () => void
  onSend?: () => void
}) {
  const t = useTheme()
  const [expanded, setExpanded] = useState(false)
  const jump = () => {
    if (quote.file) { openTab(quote.sourceThreadId, { kind: 'file', path: quote.file.path, root: quote.file.root, line: quote.file.startLine }); return }
    if (quote.side || quote.terminal) { setExpanded(value => !value); return }
    openFind(paneId, quote.sourceThreadId)
    setFindQuery(paneId, quoteJumpQuery(quote.text))
  }
  return (
    <div testId={`quote-chip-${quote.id}`} style={{ display: 'flex', flexDirection: 'column', borderRadius: 9, borderWidth: 1, borderColor: ink(t, 0.09), backgroundColor: ink(t, 0.03), paddingLeft: 10, paddingRight: 6, paddingTop: 6, paddingBottom: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <Icon source={T.quote} size={13} color={t.textTertiary} style={{ flexShrink: 0 }} />
        <div testId={`quote-jump-${quote.id}`} role="button" aria-label={quote.file ? 'Jump to the quoted lines' : quote.terminal ? (expanded ? 'Hide terminal selection' : 'Show exactly what will be sent') : quote.side ? (expanded ? 'Hide side chat excerpt' : 'Show side chat excerpt') : 'Jump to the quoted passage'} tabIndex={0} onClick={jump} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') jump() }}
          style={{ display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, flexShrink: 1, minWidth: 0, cursor: 'pointer' }}>
          <Label color={t.text} size={12.5} lineHeight={17} truncate>{quotePreview(quote.text)}</Label>
          <Label color={t.textTertiary} size={11.5} lineHeight={16} style={{ flexShrink: 0 }}>{quoteSourceLabel(quote)}</Label>
        </div>
        <IconButton testId={`quote-comment-${quote.id}`} label={quote.comment ? 'Edit comment' : 'Add comment'} icon={G.pencil} motion="edit" glyph={12} size="sm" active={editing || !!quote.comment} onClick={onEdit} />
        <IconButton testId={`quote-remove-${quote.id}`} label="Remove quote" icon={A.remove} motion="remove" glyph={12} size="sm" onClick={onRemove} />
      </div>
      {(quote.side || quote.terminal) && expanded && (
        <div style={{ maxHeight: 160, overflowY: 'scroll', paddingLeft: 21, paddingRight: 6 }}>
          {quote.terminal && <Label color={t.textTertiary} size={11.5} lineHeight={16}>{[quote.terminal.cwd, quote.terminal.command, quote.terminal.exitCode != null ? `exit ${quote.terminal.exitCode}` : null, quote.terminal.omittedChars > 0 ? `${quote.terminal.omittedChars} character${quote.terminal.omittedChars === 1 ? '' : 's'} omitted` : null].filter(Boolean).join(' · ')}</Label>}
          <Label color={t.text} size={13} lineHeight={19}>{quote.text}</Label>
        </div>
      )}
      {quote.comment && !editing && <Label color={t.textSecondary} size={12} lineHeight={16} style={{ paddingLeft: 21, paddingTop: 2 }}>{quote.comment}</Label>}
      {editing && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 21, paddingTop: 6, paddingBottom: 2 }}>
          <TextField
            testId={`quote-comment-input-${quote.id}`}
            label="Comment on this quote"
            placeholder="Your comment on this quote…"
            value={quote.comment}
            onChange={onComment}
            // Escape closes the editor like Save (#39): the comment is held
            // in the draft as it is typed, so closing never discards it and
            // it stays readable under the chip, ready to reopen.
            onKeyDown={(event) => { if (event.key === 'escape') { event.preventDefault?.(); onEdit() } }}
            onSubmit={(event) => { if (isPrimary(event.modifiers) && onSend) onSend(); else onEdit() }}
            autoFocus
            width="100%"
          />
          {/* Save and Send are visible, with their chords, never keyboard-only (#290). */}
          <div style={{ display: 'flex', flexDirection: 'row', justifyContent: 'flex-end', gap: 6 }}>
            <Button variant="ghost" size="sm" testId={`quote-comment-save-${quote.id}`} kbd="↵" onClick={onEdit}>Save</Button>
            {onSend && <Button variant="primary" size="sm" testId={`quote-comment-send-${quote.id}`} kbd="⌘↵" onClick={onSend}>Send</Button>}
          </div>
        </div>
      )}
    </div>
  )
}
