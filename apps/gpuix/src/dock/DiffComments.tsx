// The diff line comment surfaces (#105): the editor a line click opens, the
// queued comment cards under their file, and the queue bar that hands the
// comments to the composer. Cards quote their lines in the active theme's
// diff colors, so a comment matches the diff it annotates in both themes.
// Anchoring, stale marking, and serialization live in `diffComments.ts`.
import { useEffect, useState } from 'react'
import { seedComposerDraft } from '../composer/store.ts'
import { callThread, onOpenEvent } from '../state.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { toast } from '../shell/toasts.tsx'
import { FONT_MONO, over } from '../theme.ts'
import { alpha } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import {
  diffCommentLabel,
  diffCommentTruncated,
  firstLineOnSide,
  MAX_QUOTED_LINES,
  quoteRange,
  serializeDiffComments,
  type DiffComment,
  type DiffCommentSide,
  type QuotedLine,
} from './diffComments.ts'
import {
  clearDiffComments,
  queueDiffComment,
  recheckDiffCommentsAgainstThread,
  removeDiffComment,
  updateDiffComment,
  useDiffComments,
} from './diffCommentQueue.ts'
import type { DiffSettings } from './diffSettings.ts'

/** A comment being written: where it anchors, before its text exists. */
export interface CommentDraft {
  path: string
  side: DiffCommentSide
  startLine: number
  endLine: number
}

const diffColors = (t: ReturnType<typeof useTheme>, palette: DiffSettings['palette']) => ({
  add: palette === 'colorblind' ? '#0072B2' : t.green,
  del: palette === 'colorblind' ? '#D55E00' : t.red,
})

function QuotedLines({ quoted, palette }: { quoted: readonly QuotedLine[]; palette: DiffSettings['palette'] }) {
  const t = useTheme()
  const { add, del } = diffColors(t, palette)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', borderRadius: 6, overflow: 'hidden' }}>
      {quoted.map((line, i) => {
        const color = line.kind === 'add' ? add : line.kind === 'del' ? del : t.textTertiary
        const bg = line.kind === 'ctx' ? undefined : over(alpha(color, 0.08), t.v('--background'))
        return (
          <div key={i} style={{ display: 'flex', backgroundColor: bg, paddingLeft: 8, paddingRight: 8 }}>
            <Label color={color} size={12} style={{ width: 12, flexShrink: 0 }}>{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</Label>
            <div style={{ flexGrow: 1, minWidth: 0, overflow: 'hidden' }}>
              <text style={{ color: t.text, fontSize: 12, lineHeight: 19.8, fontFamily: FONT_MONO, userSelect: 'text', whiteSpace: 'pre' } as never}>{line.text}</text>
            </div>
          </div>
        )
      })}
    </div>
  )
}

const cardStyle = (t: ReturnType<typeof useTheme>) => ({
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 6,
  padding: 10,
  borderWidth: 1,
  borderColor: t.border,
  borderRadius: 8,
  backgroundColor: t.v('--background'),
})

/**
 * The editor for one draft. The side switch and range fields are the
 * keyboard path to any line; clicking another line in the same file while
 * the editor is open extends the end to that line. Queueing never sends.
 */
export function DiffCommentEditor({ threadId, source, patch, draft, palette = 'default', onDraft, onClose }: {
  threadId: string
  source: string
  patch: string
  draft: CommentDraft
  palette?: DiffSettings['palette']
  onDraft: (draft: CommentDraft) => void
  onClose: () => void
}) {
  const t = useTheme()
  const [text, setText] = useState('')
  // One line past the cap tells a full quote from a truncated one.
  const quotedAll = quoteRange(patch, draft.path, draft.side, draft.startLine, draft.endLine, MAX_QUOTED_LINES + 1)
  const truncated = quotedAll.length > MAX_QUOTED_LINES
  const quoted = truncated ? quotedAll.slice(0, MAX_QUOTED_LINES) : quotedAll
  const label = diffCommentLabel(draft)
  const queue = () => {
    if (!text.trim() || !quoted.length) return
    const [startLine, endLine] = draft.startLine <= draft.endLine ? [draft.startLine, draft.endLine] : [draft.endLine, draft.startLine]
    const added = queueDiffComment(threadId, {
      id: crypto.randomUUID(),
      path: draft.path,
      side: draft.side,
      startLine,
      endLine,
      quoted,
      ...(truncated ? { truncated: true } : {}),
      text: text.trim(),
      stale: false,
      source,
    })
    if (!added) { toast.warning('The comment queue is full. Send or remove some comments first.'); return }
    toast(`Comment queued on ${label}`)
    onClose()
  }
  // Only offer the switch when both sides show lines. Switching lands on
  // that side's first changed line, the same start the Comment button picks.
  const bothSides = firstLineOnSide(patch, draft.path, 'new') != null && firstLineOnSide(patch, draft.path, 'old') != null
  const pickSide = (side: string) => {
    if (side !== 'new' && side !== 'old') return
    const line = firstLineOnSide(patch, draft.path, side)
    if (line != null) onDraft({ ...draft, side, startLine: line, endLine: line })
  }
  const lineField = (name: 'startLine' | 'endLine', fieldLabel: string) => (
    <TextField
      label={fieldLabel}
      testId={`diff-comment-${name === 'startLine' ? 'start' : 'end'}`}
      size="sm"
      width={64}
      value={String(draft[name])}
      onChange={(value) => {
        const line = Number.parseInt(value, 10)
        if (Number.isFinite(line) && line >= 1) onDraft({ ...draft, [name]: line })
        else if (value === '') onDraft({ ...draft, [name]: 1 })
      }}
    />
  )
  return (
    <div testId="diff-comment-editor" style={cardStyle(t)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Label color={t.text} size={12} style={{ flexGrow: 1 }}>{`Comment on ${label}`}</Label>
        {bothSides && <Segmented testId="diff-comment-side" aria-label="Comment side" size="sm" value={draft.side} onChange={pickSide} options={[{ value: 'new', label: 'New' }, { value: 'old', label: 'Removed' }]} />}
        <Label color={t.textTertiary} size={11}>Lines</Label>
        {lineField('startLine', 'Start line')}
        <Label color={t.textTertiary} size={11}>to</Label>
        {lineField('endLine', 'End line')}
      </div>
      {quoted.length ? <QuotedLines quoted={quoted} palette={palette} /> : <Label color={t.warning} size={11}>No diff lines in that range. Pick lines the diff shows.</Label>}
      {truncated && <Label color={t.textTertiary} size={11}>{`Quote shows the first ${MAX_QUOTED_LINES} lines.`}</Label>}
      <TextArea
        label={`Comment on ${label}`}
        testId="diff-comment-text"
        autoFocus
        minRows={2}
        maxRows={5}
        placeholder="Your comment on these lines…"
        value={text}
        onChange={setText}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Label color={t.textTertiary} size={11} style={{ flexGrow: 1 }}>Click another line to extend the range.</Label>
        <Button variant="ghost" size="sm" testId="diff-comment-cancel" onClick={onClose}>Cancel</Button>
        <Button variant="primary" size="sm" testId="diff-comment-queue" disabled={!text.trim() || !quoted.length} onClick={queue}>Queue</Button>
      </div>
    </div>
  )
}

/** One file's queued comments, editable and removable before sending. */
export function DiffCommentCards({ threadId, path, palette = 'default' }: {
  threadId: string
  path: string
  palette?: DiffSettings['palette']
}) {
  const comments = useDiffComments(threadId).filter((comment) => comment.path === path)
  if (!comments.length) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {comments.map((comment) => <DiffCommentCard key={comment.id} threadId={threadId} comment={comment} palette={palette} />)}
    </div>
  )
}

function DiffCommentCard({ threadId, comment, palette }: { threadId: string; comment: DiffComment; palette: DiffSettings['palette'] }) {
  const t = useTheme()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(comment.text)
  const label = diffCommentLabel(comment)
  return (
    <div testId={`diff-comment-${comment.id}`} style={cardStyle(t)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Label color={t.text} size={12} style={{ flexGrow: 1 }}>{label}</Label>
        {comment.stale && <Label color={t.warning} size={11}>Stale, code changed since</Label>}
        <Button variant="ghost" size="sm" testId={`diff-comment-edit-${comment.id}`} label={`Edit comment on ${label}`} onClick={() => { setText(comment.text); setEditing(!editing) }}>Edit</Button>
        <Button variant="ghost" size="sm" danger testId={`diff-comment-remove-${comment.id}`} label={`Remove comment on ${label}`} onClick={() => removeDiffComment(threadId, comment.id)}>Remove</Button>
      </div>
      <QuotedLines quoted={comment.quoted} palette={palette} />
      {diffCommentTruncated(comment) && <Label color={t.textTertiary} size={11}>{`Quote shows the first ${MAX_QUOTED_LINES} lines.`}</Label>}
      {editing ? (
        <>
          <TextArea label={`Comment on ${label}`} testId={`diff-comment-edit-text-${comment.id}`} autoFocus minRows={2} maxRows={5} value={text} onChange={setText} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
            <Button variant="primary" size="sm" testId={`diff-comment-save-${comment.id}`} disabled={!text.trim()} onClick={() => { updateDiffComment(threadId, comment.id, { text: text.trim() }); setEditing(false) }}>Save</Button>
          </div>
        </>
      ) : (
        <Label color={t.textSecondary} size={12} lineHeight={17}>{comment.text}</Label>
      )}
    </div>
  )
}

/** Thread patches being fetched for a recheck, so every mounted bar shares one read. */
const recheckInFlight = new Map<string, Promise<void>>()

/**
 * The queue bar: how many comments wait, how many went stale, and the one
 * explicit handoff. Sending inserts the blocks into the composer draft and
 * clears the queue; it never sends the message itself.
 */
export function DiffCommentBar({ threadId }: { threadId: string }) {
  const t = useTheme()
  const comments = useDiffComments(threadId)
  // A comment anchored in one turn is not rechecked by that turn's own
  // patch, which never changes. Recheck it against the cumulative thread
  // patch when the bar mounts, when the queue changes, and after a later
  // turn completes, so changed quoted lines read stale before sending.
  const recheckPaths = [...new Set(comments
    .filter((comment) => !comment.stale && comment.side === 'new'
      && (comment.source.startsWith('turn:') || comment.source.startsWith('commit:'))
      && comment.quoted.length > 0 && comment.quoted.every((line) => line.kind === 'add'))
    .map((comment) => comment.path))]
  const recheckKey = recheckPaths.join('\n')
  const [recheckNonce, setRecheckNonce] = useState(0)
  useEffect(() => onOpenEvent((event) => {
    if (event.thread_id === threadId && (event.kind === 'turn_completed' || event.kind === 'workspace_reverted')) setRecheckNonce((n) => n + 1)
  }), [threadId])
  useEffect(() => {
    if (!recheckKey) return
    const key = `${threadId}\n${recheckKey}`
    if (recheckInFlight.has(key)) return
    const run = (async () => {
      for (const path of recheckKey.split('\n')) {
        try {
          const result = await callThread(threadId, 'threads.diff', { thread_id: threadId, source: { kind: 'thread' }, path, include_patch: true })
          if (!result.patch_truncated) recheckDiffCommentsAgainstThread(threadId, path, result.patch)
        } catch { /* an away machine or a thread with no checkpoint yet leaves the queue as it is */ }
      }
    })()
    recheckInFlight.set(key, run)
    void run.finally(() => { if (recheckInFlight.get(key) === run) recheckInFlight.delete(key) })
  }, [threadId, recheckKey, recheckNonce])
  if (!comments.length) return null
  const stale = comments.filter((comment) => comment.stale).length
  const send = () => {
    seedComposerDraft(`thread:${threadId}`, { text: serializeDiffComments(comments) })
    clearDiffComments(threadId)
    toast.success(`${comments.length} ${comments.length === 1 ? 'comment' : 'comments'} added to the draft`)
  }
  return (
    <div testId="diff-comment-bar" style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 10, paddingRight: 6, paddingTop: 6, paddingBottom: 6, marginLeft: 8, marginRight: 8, marginTop: 6, marginBottom: 6, borderRadius: 8, borderWidth: 1, borderColor: t.border, flexShrink: 0 }}>
      <Label color={t.text} size={12} style={{ flexGrow: 1 }}>
        {`${comments.length} queued ${comments.length === 1 ? 'comment' : 'comments'}${stale ? ` · ${stale} stale` : ''}`}
      </Label>
      <Button variant="ghost" size="sm" testId="diff-comment-clear" onClick={() => clearDiffComments(threadId)}>Clear</Button>
      <Button variant="primary" size="sm" testId="diff-comment-send" onClick={send}>Send to composer</Button>
    </div>
  )
}
