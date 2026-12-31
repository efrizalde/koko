// Sent attachments stay read-only. Editing a draft creates a new upload only on Save.
import { useWindowSize } from '@gpuix/react'
import { FONT_MONO } from '../theme.ts'
import { TextArea } from '../kit/TextArea.tsx'
import { editableAttachmentText } from './attached.ts'
import { Working } from '../kit/Working.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatBytes, textPreviewOf, truncatedNote, type TextPreview } from '../../../../packages/koko-client/src/textPreview.ts'
import { useApp, useThreadLive } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Dialog } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { muted } from '../transcript/kit.tsx'
import { CodeChunk, lineChunks } from '../transcript/markdown.tsx'
import { writeClipboardText } from '../platform/os.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toastProblem } from '../problems/toast.ts'
import { attachmentPreviewSpoken } from './attachmentPreviewSpoken.ts'
import { Icon } from '../icons.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { G } from './glyphs.ts'
import { T } from '../transcript/glyphs.ts'
import { SwapOnChange } from '../transcript/motion.tsx'
import { assetBytes, assetTextHead, seedComposerDraft } from './store.ts'

/** Copy the previewed text, the bubble's copy action in miniature. Copied
 *  shows only once the clipboard write lands; a failure keeps its problem
 *  toast as the single spoken source. */
function CopyPreview({ text, copied, copying, onCopy }: { text: string; copied: boolean; copying: boolean; onCopy: () => void }) {
  const t = useTheme()
  return (
    <IconButton
      testId="attachment-text-copy"
      label={copied ? 'Copied' : 'Copy preview text'}
      icon={G.copyPreview}
      motion="copyPreview"
      size="sm"
      disabled={!text || copying}
      onClick={onCopy}
    >
      <SwapOnChange kind="icon" active={copied ? 'check' : 'copy'}>
        <Icon source={copied ? T.check : G.copyPreview} size={13.5} color={copied ? t.green : t.iconSecondary} style={{ pointerEvents: 'none' }} />
      </SwapOnChange>
    </IconButton>
  )
}

type Loaded = { preview: TextPreview; shownBytes: number; totalSize: number }

export function AttachmentTextPreview({ assetId, name, size, machineId, draftThreadId, onSave, paste, onClose }: {
  assetId: string
  name: string
  size: number
  machineId?: string
  draftThreadId?: string
  onSave?: (text: string) => Promise<void>
  paste?: string
  onClose: () => void
}) {
  const t = useTheme()
  const threadId = useApp(s => draftThreadId ?? s.selectedId)
  const viewport = useWindowSize({ intervalMs: 250 })
  const [expanded, setExpanded] = useState(false)
  const height = Math.max(90, Math.min(expanded ? Infinity : 480, viewport.height - 178))
  const rows = Math.floor((height - 24) / 20)
  const [editor, setEditor] = useState<{ original: string; value: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const dirty = editor && editor.value !== editor.original
  const close = () => {
    if (busy) return false
    if (dirty) { setDiscard(true); return false }
    return true
  }
  // An away machine's attachment waits and loads when the machine is back,
  // as its image does (`AttachmentImage`).
  const live = useThreadLive(threadId, machineId)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [copied, setCopied] = useState(false)
  const [copiedAttempt, setCopiedAttempt] = useState(0)
  const [copying, setCopying] = useState(false)
  const [spoken, setSpoken] = useState('')
  const copyingRef = useRef(false)
  const aliveRef = useRef(true)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false; clearTimeout(copiedTimer.current) }
  }, [])
  useEffect(() => {
    if (editor) return // Reconnecting must never replace unsaved edits.
    let current = true
    setLoaded(null)
    setFailed(false)
    setCopied(false)
    setCopiedAttempt(0)
    setError('')
    if (paste?.startsWith('data:')) {
      const bytes = Buffer.from(paste.slice(paste.indexOf(',') + 1), 'base64')
      try {
        const original = editableAttachmentText(bytes, size)
        setEditor({ original, value: original })
        return
      } catch {
        // Restored draft bytes may be incomplete. Fall back to the daemon copy.
      }
    }
    void assetTextHead(assetId, threadId ?? undefined, machineId).then(head => {
      if (!current) return
      if (!head) { setFailed(true); return }
      setLoaded({ preview: textPreviewOf(head.bytes, head.totalSize), shownBytes: head.bytes.length, totalSize: head.totalSize })
    })
    return () => { current = false }
  }, [assetId, threadId, machineId, live, attempt, paste, size, !!editor])
  const text = editor?.value ?? (loaded?.preview.kind === 'text' ? loaded.preview.text : '')
  const chunks = useMemo(() => (!editor && text ? lineChunks(text) : []), [text, editor])
  const lines = useMemo(() => {
    let total = 1
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) total++
    return total
  }, [text])
  const edit = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const bytes = await assetBytes(assetId, threadId ?? undefined, machineId)
      if (!aliveRef.current) return
      if (!bytes) throw new Error('Couldn’t load the full file. Try again.')
      const original = editableAttachmentText(bytes, Math.max(size, loaded?.totalSize ?? 0))
      if (onSave) setEditor({ original, value: original })
      else if (draftThreadId) {
        seedComposerDraft(`thread:${draftThreadId}`, { text: original })
        onClose()
      }
    } catch (e) {
      if (aliveRef.current) setError(problemSentence(e, { action: 'open the file' }))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }
  const save = async () => {
    if (!onSave || !dirty || busy) return
    setBusy(true)
    setError('')
    try {
      await onSave(text)
      if (aliveRef.current) onClose()
    } catch (e) {
      if (aliveRef.current) { setBusy(false); setError(problemSentence(e, { action: 'save the attachment' })) }
    }
  }
  const truncated = loaded?.preview.kind === 'text' && loaded.preview.truncated
  const note = loaded?.preview.kind === 'text' ? (truncated ? truncatedNote(loaded.shownBytes, loaded.totalSize) : formatBytes(size)) : ''
  const line = error || (editor && !copied ? '' : attachmentPreviewSpoken(
    failed ? { state: 'failed', name }
    : copied ? { state: 'copied', name }
    : loaded?.preview.kind === 'binary' ? { state: 'binary', name }
    : loaded?.preview.kind === 'text' ? { state: 'ready', name, note }
    : { state: 'loading' },
  ))
  // Clearing first makes a repeat speak again: Try again landing on the
  // same failure, and copying the same text twice. Loading clears the
  // line, so a machine coming back speaks the ready line it reloads.
  const lineKey = `${attempt}:${copiedAttempt}:${line}`
  useEffect(() => {
    if (!line) { setSpoken(''); return }
    setSpoken('')
    const timer = setTimeout(() => setSpoken(line), 50)
    return () => clearTimeout(timer)
  }, [lineKey, line])
  const copy = () => {
    if (!text || copyingRef.current) return
    copyingRef.current = true
    if (aliveRef.current) setCopying(true)
    const pinned = text
    void writeClipboardText(pinned).then(
      () => {
        if (!aliveRef.current) return
        setCopied(true)
        setCopiedAttempt(a => a + 1)
        clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => setCopied(false), 1400)
      },
      (error) => toastProblem(error, { action: 'copy the preview text', retry: copy }),
    ).finally(() => {
      copyingRef.current = false
      if (aliveRef.current) setCopying(false)
    })
  }
  return (
    <Dialog width={expanded ? viewport.width : 760} radius={12} onClose={onClose} canClose={close} testId="attachment-text-preview">
      <div testId="attachment-text-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: 10, paddingLeft: 14, borderBottomWidth: 1, borderColor: t.borderLight }}>
        <Icon source={editor ? G.pencil : G.file} size={15} color={t.textSecondary} />
        <Label size={14} weight={600} truncate color={t.text} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{name}</Label>
        {(editor || loaded?.preview.kind === 'text') && <CopyPreview text={text} copied={copied} copying={copying} onCopy={copy} />}
        <IconButton size="sm" icon={A.expandOutput} active={expanded} motion="expandOutput" label={expanded ? 'Restore size' : 'Expand'} onClick={() => setExpanded(!expanded)} />
        <IconButton testId="dialog-close" size="sm" icon={G.x} motion="closePreview" label="Close" disabled={busy} onClick={() => { if (close()) onClose() }} />
      </div>
      {editor ? (
        <div style={{ display: 'flex', flexDirection: 'column', padding: 12, overflow: 'hidden', backgroundColor: t.codeSurface }}>
          <TextArea bare startAtTop testId="attachment-text-editor" label={name} width="100%" disabled={busy}
            minRows={rows} maxRows={rows} style={{ fontFamily: FONT_MONO, fontSize: 13, lineHeight: 20 }}
            value={text} onChange={value => { setEditor({ ...editor, value }); setDiscard(false); setError(''); setCopied(false) }} />
        </div>
      ) : loaded?.preview.kind === 'text' ? (
        <virtual-list style={{ height, backgroundColor: t.codeSurface }} estimatedItemHeight={300} overdraw={240}>
          {chunks.map((chunk, i) => (
            <CodeChunk key={i} text={chunk} wrap={true} first={i === 0} last={i === chunks.length - 1} />
          ))}
        </virtual-list>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, padding: 16 }}>
          {failed ? (
            <>
              <Label color={t.text}>Couldn't load this preview.</Label>
              <Button testId="attachment-text-retry" variant="ghost" size="sm" onClick={() => setAttempt(a => a + 1)}>Try again</Button>
            </>
          ) : loaded?.preview.kind === 'binary' ? (
            <Label color={t.text}>This file doesn't look like text, so it can't preview.</Label>
          ) : (
            <Working size={14} label="Loading preview" />
          )}
        </div>
      )}
      {error && <Label size={12} color={t.red} style={{ padding: 10 }}>{error}</Label>}
      {(editor || loaded?.preview.kind === 'text') && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 10, paddingLeft: 14, borderTopWidth: 1, borderColor: t.borderLight }}>
          <Label size={12} color={muted(t)} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            {discard ? 'Discard your edits?' : editor ? `${lines} ${lines === 1 ? 'line' : 'lines'} · ${text.length.toLocaleString()} characters` : note}
          </Label>
          {discard ? <>
            <Button size="sm" variant="ghost" onClick={() => setDiscard(false)}>Keep editing</Button>
            <Button size="sm" variant="destructive" onClick={onClose}>Discard</Button>
          </> : editor ? <>
            <Button size="sm" testId="attachment-text-cancel" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button size="sm" testId="attachment-text-save" variant="primary" busy={busy} disabled={!onSave || !dirty || !text || busy} onClick={() => void save()}>Save</Button>
          </> : (onSave || draftThreadId) && (
            <Button size="sm" icon={G.pencil} motion="edit" testId="attachment-text-edit" busy={busy} disabled={busy} onClick={() => void edit()}>{onSave ? 'Edit copy' : 'Edit as draft'}</Button>
          )}
        </div>
      )}
    </Dialog>
  )
}
