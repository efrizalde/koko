// Share a message as an image (#341): the action beside Copy, and the dialog it opens.
// The dialog shows the exact PNG that will leave the app — rendered offscreen from the
// message itself, diagrams included — with one primary action (Copy image) and Save
// beside it. A long message shares as several pages; the dialog says so and lets the
// reader page through them before anything is copied or saved.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { MessageAction } from './MessageAction.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { copyImage, saveImagePages } from '../platform/files.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'
import { muted } from './kit.tsx'
import { storeImageBytes } from './imageFiles.ts'
import { renderShareImage, sharePalette, type ShareImageResult } from './shareImage.ts'
import { shareImageSpoken } from './shareImageSpoken.ts'
import { useTranscriptRowLease } from './Window.tsx'

const PREVIEW_WIDTH = 552
const PREVIEW_MAX_HEIGHT = 440

export function ShareImageAction({ markdown, threadId, plain = false, testId }: { markdown: string; threadId?: string | null; plain?: boolean; testId?: string }) {
  const [open, setOpen] = useState(false)
  useTranscriptRowLease(open)
  return (
    <>
      <MessageAction testId={testId} label="Share as image" icon={T.share} motion="shareImage" glyph={13.5} size="sm" disabled={!markdown.trim()} onClick={() => setOpen(true)} />
      {open && <ShareImageDialog markdown={markdown} threadId={threadId ?? null} plain={plain} onClose={() => setOpen(false)} />}
    </>
  )
}

function ShareImageDialog({ markdown, threadId, plain, onClose }: { markdown: string; threadId: string | null; plain: boolean; onClose: () => void }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const palette = useMemo(() => sharePalette(t), [t])
  const [result, setResult] = useState<ShareImageResult | null>(null)
  const [previews, setPreviews] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState<'copy' | 'save' | null>(null)
  const [copied, setCopied] = useState<number | null>(null)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const abort = new AbortController()
    setResult(null)
    setError(null)
    setPage(0)
    void (async () => {
      try {
        const rendered = await renderShareImage(markdown, palette, { threadId, plain, signal: abort.signal })
        if (abort.signal.aborted) return
        const files = await Promise.all(rendered.pages.map((p) => storeImageBytes(p.png, 'image/png')))
        if (abort.signal.aborted) return
        setResult(rendered)
        setPreviews(files)
      } catch (e) {
        if (!abort.signal.aborted) setError(problemSentence(e, { action: 'share the message as an image' }))
      }
    })()
    return () => abort.abort()
  }, [markdown, palette, threadId, plain, attempt])

  const pages = result?.pages ?? []
  const current = pages[page]
  const previewWidth = PREVIEW_WIDTH - 24
  const previewHeight = current ? Math.min(PREVIEW_MAX_HEIGHT, (previewWidth * current.height) / current.width) : PREVIEW_MAX_HEIGHT
  const clearCopied = () => {
    if (copiedTimer.current) clearTimeout(copiedTimer.current)
    copiedTimer.current = null
    setCopied(null)
  }
  const copy = () => {
    if (!current || busy) return
    clearCopied()
    setBusy('copy')
    try {
      copyImage(renderer, current.png)
      const copiedPage = page + 1
      setCopied(copiedPage)
      copiedTimer.current = setTimeout(() => setCopied((standing) => standing === copiedPage ? null : standing), 1400)
    } catch {
      toast.error('Unable to copy image', { description: 'Use Save image instead, or check clipboard permissions.' })
    } finally { setBusy(null) }
  }
  const save = async () => {
    if (!pages.length || busy) return
    clearCopied()
    setBusy('save')
    try {
      if (await saveImagePages(renderer, pages.map((p) => p.png))) onClose()
    } catch {
      toast.error('Unable to save image', { description: 'Choose another location and retry.' })
    } finally { setBusy(null) }
  }

  const spoken = shareImageSpoken(error ? { state: 'failed', error } : !result ? { state: 'preparing' } : busy === 'save' ? { state: 'saving', pages: pages.length } : copied !== null ? { state: 'copied', pages: pages.length, page: copied } : { state: 'ready', pages: pages.length, page: page + 1 })
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !busy) onClose() }} testId="share-image-dialog" width={600}>
      <div role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <AlertDialogHeader>
        <AlertDialogTitle>Share as image</AlertDialogTitle>
        <AlertDialogDescription>
          {result?.paginated
            ? `This message is long, so it shares as ${pages.length} images. Copy takes the page shown; Save writes every page.`
            : 'The message as a picture, diagrams included. Nothing around it is included.'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 16, paddingRight: 16, paddingBottom: 4 }}>
        {error ? (
          <div testId="share-image-error" style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
            <Label color={muted(t)}>{error}</Label>
            <Button variant="secondary" testId="share-image-retry" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
          </div>
        ) : !result ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 180, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface }}>
            <Label color={muted(t)}>Preparing image…</Label>
          </div>
        ) : (
          <>
            <div testId="share-image-preview" style={{ display: 'flex', justifyContent: 'center', borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface, padding: 12 }}>
              <img
                src={previews[page]}
                alt={`Message image${pages.length > 1 ? `, page ${page + 1} of ${pages.length}` : ''}`}
                objectFit="contain"
                style={{ width: previewWidth, height: previewHeight, borderRadius: 6 }}
              />
            </div>
            {pages.length > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                <IconButton testId="share-image-prev" label="Previous page" icon={T.chevronLeft} motion="prevPage" size="sm" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))} />
                <Label color={muted(t)}>{`${page + 1} of ${pages.length}`}</Label>
                <IconButton testId="share-image-next" label="Next page" icon={T.chevronRight} motion="nextPage" size="sm" disabled={page >= pages.length - 1} onClick={() => setPage((p) => Math.min(pages.length - 1, p + 1))} />
              </div>
            )}
          </>
        )}
      </div>
      <AlertDialogFooter>
        <Button variant="ghost" testId="share-image-close" disabled={busy !== null} onClick={onClose}>Close</Button>
        <Button variant="secondary" testId="share-image-save" busy={busy === 'save'} disabled={!result || busy !== null} onClick={() => void save()}>Save image</Button>
        <Button variant="primary" testId="share-image-copy" busy={busy === 'copy'} disabled={!result || busy !== null} onClick={copy}>{copied !== null ? 'Copied' : 'Copy image'}</Button>
      </AlertDialogFooter>
    </AlertDialog>
  )
}
