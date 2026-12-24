// A text attachment's preview: the file's head as read-only plain text in a
// dialog (`Dialog` + `DialogHeader`, the chat-link preview's anatomy). The
// fetch is bounded (`assetTextHead`); a longer file says it shows only the
// first part. Content renders as inert text, never as HTML, whatever the
// file holds.
import { Working } from '../kit/Working.tsx'
import { useEffect, useMemo, useState } from 'react'
import { formatBytes, textPreviewOf, truncatedNote, type TextPreview } from '../../../../packages/koko-client/src/textPreview.ts'
import { useApp, useThreadLive } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { muted } from '../transcript/kit.tsx'
import { CodeChunk, lineChunks } from '../transcript/markdown.tsx'
import { copyText } from '../transcript/store.ts'
import { Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { G } from './glyphs.ts'
import { T } from '../transcript/glyphs.ts'
import { SwapOnChange } from '../transcript/motion.tsx'
import { assetTextHead } from './store.ts'

/** Copy the previewed text, the bubble's copy action in miniature. */
function CopyPreview({ text }: { text: string }) {
  const t = useTheme()
  const [copied, setCopied] = useState(false)
  return (
    <IconButton
      testId="attachment-text-copy"
      label={copied ? 'Copied' : 'Copy preview text'}
      icon={G.copyPreview}
      motion="copyPreview"
      size="sm"
      disabled={!text}
      onClick={() => {
        copyText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      }}
    >
      <SwapOnChange kind="icon" active={copied ? 'check' : 'copy'}>
        <Icon source={copied ? T.check : G.copyPreview} size={13.5} color={copied ? t.green : t.iconSecondary} style={{ pointerEvents: 'none' }} />
      </SwapOnChange>
    </IconButton>
  )
}

type Loaded = { preview: TextPreview; shownBytes: number; totalSize: number }

export function AttachmentTextPreview({ assetId, name, size, machineId, onClose }: { assetId: string; name: string; size: number; machineId?: string; onClose: () => void }) {
  const t = useTheme()
  const threadId = useApp(s => s.selectedId)
  // An away machine's attachment waits and loads when the machine is back,
  // as its image does (`AttachmentImage`).
  const live = useThreadLive(threadId, machineId)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let current = true
    setLoaded(null)
    setFailed(false)
    void assetTextHead(assetId, threadId ?? undefined, machineId).then(head => {
      if (!current) return
      if (!head) { setFailed(true); return }
      setLoaded({ preview: textPreviewOf(head.bytes, head.totalSize), shownBytes: head.bytes.length, totalSize: head.totalSize })
    })
    return () => { current = false }
  }, [assetId, threadId, machineId, live, attempt])
  const text = loaded?.preview.kind === 'text' ? loaded.preview.text : ''
  const chunks = useMemo(() => (text ? lineChunks(text) : []), [text])
  const truncated = loaded?.preview.kind === 'text' && loaded.preview.truncated
  return (
    <Dialog width={720} onClose={onClose} testId="attachment-text-preview">
      <DialogHeader title={name} onClose={onClose} />
      {loaded?.preview.kind === 'text' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16 }}>
          <Label color={muted(t)} style={{ flexGrow: 1 }}>{truncated ? truncatedNote(loaded.shownBytes, loaded.totalSize) : formatBytes(size)}</Label>
          <CopyPreview text={text} />
        </div>
      )}
      {loaded?.preview.kind === 'text' ? (
        <virtual-list style={{ height: 480, backgroundColor: t.codeSurface }} estimatedItemHeight={300} overdraw={240}>
          {chunks.map((chunk, i) => (
            <div key={i} style={{ paddingLeft: 16, paddingRight: 16, paddingTop: i === 0 ? 12 : 0, paddingBottom: i === chunks.length - 1 ? 12 : 0 }}>
              <CodeChunk text={chunk} wrap={true} />
            </div>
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
    </Dialog>
  )
}
