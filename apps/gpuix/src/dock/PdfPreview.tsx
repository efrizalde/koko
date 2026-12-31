// In-app PDF viewer rendered inside Koko's embedded web view (`webHost` / `<WebSurface>`) using
// the daemon's ticketed virtualized PDF.js page (`/pdf/{ticket}/`). Works across macOS, Windows,
// Linux WPE (even with `-DENABLE_PDFJS=OFF`), and remote paired machines via `openPage`.
import { useContext, useEffect, useId, useRef, useState } from 'react'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds, type ElementBoundsEvent } from '../native/layout.ts'
import { useWebLayer } from '../native/web-occlusion.ts'
import { webHost } from '../native/webview.ts'
import { WEB_VIEW_MISSING } from '../native/webview-support.ts'
import { WebSurface, WEB_SURFACE_HOST } from '../native/WebSurface.tsx'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { mediaMissKey, permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { assetBytes } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { downloadsDir, osLabels, savePanelDialog } from '../platform/os.ts'
import { readPref, writePref } from '../platform/prefs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { visualTheme } from '../preview/theme.ts'
import { toast } from '../shell/toasts.tsx'
import { machineOfThreadId, requireThreadClient, useThreadLive } from '../state.ts'
import { DocumentKeys, type DocumentKey } from '../tabs/hidden.ts'
import { actOnThreadFile } from '../transcript/threadFiles.ts'
import { Label, useTheme } from '../ui.tsx'
import { DockEmpty } from './parts.tsx'

const LAST_SAVE_DIR = 'koko.save.directory'
const PDF_NAV_KEYS = new Set(['up', 'down', 'left', 'right', 'pageup', 'pagedown', 'space', 'home', 'end'])

function safePdfFileName(name?: string): string {
  const cleaned = [...(name ?? 'document.pdf').replace(/[/\\:*?"<>|]/g, '-')].filter((c) => c >= ' ').join('').trim()
  if (!cleaned) return 'document.pdf'
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`
}

async function saveAssetPdf(host: object | null | undefined, threadId: string, assetId: string, name?: string) {
  const bytes = await assetBytes(assetId, threadId as never)
  if (!bytes) throw new Error('Could not read the PDF attachment.')
  const suggested = safePdfFileName(name)
  const directory = readPref<string | null>(LAST_SAVE_DIR, null) ?? downloadsDir()
  const chosen = await savePanelDialog(host, directory, suggested)
  if (!chosen) return
  if (!path.basename(chosen)) throw new Error('Choose a file name first.')
  writePref(LAST_SAVE_DIR, path.dirname(chosen))
  const target = chosen.toLowerCase().endsWith('.pdf') ? chosen : `${chosen}.pdf`
  await writeFile(target, bytes)
  toast.success(`Saved ${path.basename(target)}`)
}

/** Header-equipped tab body for stored PDF attachments (`kind: 'pdf'`). */
export function PdfAttachmentTab({ threadId, assetId, name }: { threadId: string; assetId: string; name: string }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const [reloadKey, setReloadKey] = useState(0)
  const [saving, setSaving] = useState(false)
  const save = () => {
    if (saving) return
    setSaving(true)
    void saveAssetPdf(renderer, threadId, assetId, name)
      .catch((e: unknown) => toastProblem(e, { action: 'save the PDF' }))
      .finally(() => setSaving(false))
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
      {/* The tab already names the file; this row only carries its actions. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 36, paddingLeft: 10, paddingRight: 6, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
        <div style={{ flexGrow: 1 }} />
        <IconButton icon={N.refresh} label="Reload PDF" testId="pdf-tab-reload" onClick={() => setReloadKey((n) => n + 1)} />
        <Button size="sm" variant="ghost" testId="pdf-tab-save" busy={saving} onClick={save}>Save</Button>
      </div>
      <PdfPreview threadId={threadId} assetId={assetId} name={name} reloadKey={reloadKey} onSave={save} />
    </div>
  )
}

export function PdfPreview({
  threadId,
  path: filePath,
  externalPath,
  root,
  assetId,
  name,
  reloadKey = 0,
  onSave,
}: {
  threadId?: string
  /** Workspace, project, absolute, or allowed-outside path. */
  path?: string
  /** Path passed to OS open/reveal fallback (defaults to `path`). */
  externalPath?: string
  /** Root for relative `path`: `'thread'` (default) or `'project'`. */
  root?: 'thread' | 'project'
  /** Stored upload UUID or content-addressed media hash. */
  assetId?: string
  name?: string
  /** Increment to re-mint the ticket and re-read from disk. */
  reloadKey?: number
  /** Save callback for stored PDF attachments. */
  onSave?: () => void
}) {
  const t = useTheme()
  const live = useThreadLive(threadId ?? null)
  const uid = useId()
  const frameId = `pdf:${uid}`
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [legacy, setLegacy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Retry and Reload are explicit actions: they bypass the negative cache below. A reconnect or
  // remount with the same counters is not one, so it serves the remembered miss instead.
  const explicitAt = useRef({ attempt, reloadKey })

  const openPath = externalPath ?? filePath
  const canOpenExternally = !!threadId && !!openPath
  const fallback = !webHost.available || legacy || !threadId || (!filePath && !assetId)
  // Keep an open PDF and its scroll position across brief reconnect blips; only retry when errored.
  const reopen = error ? live : true

  useEffect(() => {
    if (fallback) return
    let alive = true
    let close = () => {}
    setUrl(null)
    setError(null)
    setLegacy(false)
    const explicit = attempt !== explicitAt.current.attempt || reloadKey !== explicitAt.current.reloadKey
    explicitAt.current = { attempt, reloadKey }
    // A stored PDF that is permanently gone or denied is remembered for a short window (#479):
    // reconnects and remounts serve the miss instead of re-asking, until it expires or the user
    // retries. The key is the media key, so an asset another surface confirmed missing is shared.
    const account = activeEnvironment().id
    const missKey = assetId ? mediaMissKey(machineOfThreadId(threadId!) ?? 'local', assetId) : null
    const remembered = missKey ? sharedNegativeCache.lookup(account, missKey, explicit) : null
    if (remembered) {
      setError(Object.assign(Error(remembered.kind === 'permission' ? 'Permission denied' : 'No such file'), {
        data: { problem: { kind: remembered.kind, detail: name ?? assetId } },
      }))
      return
    }
    const probe = missKey ? sharedNegativeCache.begin(account) : null
    let client: ReturnType<typeof requireThreadClient>
    try {
      client = requireThreadClient(threadId!)
    } catch (e) {
      setError(asError(e))
      return
    }
    const params = filePath
      ? { thread_id: threadId!, path: filePath, ...(root ? { root } : {}), open: true }
      : { thread_id: threadId!, asset_id: assetId!, open: true }
    void client.call('threads.pdfs.get', params).then(async (result) => {
      if (missKey) sharedNegativeCache.forget(account, missKey)
      if (!alive || !result.ticket) return
      const opened = await client.openPage(`/pdf/${encodeURIComponent(result.ticket)}/`)
      if (!alive) {
        opened.close()
        return
      }
      close = opened.close
      setUrl(`${opened.url}#theme=${t.variant}`)
    }).catch((e) => {
      const miss = permanentMissKind(e)
      if (missKey && probe && miss) sharedNegativeCache.record(probe, missKey, miss)
      if (!alive) return
      if (describeProblem(e, { action: 'open the PDF' }).kind === 'update_needed') {
        setLegacy(true)
        return
      }
      setError(asError(e))
    })
    return () => {
      alive = false
      close()
    }
  }, [fallback, threadId, filePath, root, assetId, reopen, attempt, reloadKey])

  if (fallback) {
    const body = legacy
      ? 'Update Koko on that machine to view PDFs inside the app.'
      : !webHost.available
        ? WEB_VIEW_MISSING
        : canOpenExternally
          ? 'Open this PDF in your system viewer.'
          : 'Save this PDF to open it in another viewer.'
    return (
      <div testId="pdf-fallback" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 }}>
        <DockEmpty icon={N.file} title={name ?? 'PDF document'} body={body} />
        {(canOpenExternally || onSave) && (
          <div style={{ display: 'flex', gap: 8 }}>
            {canOpenExternally && (
              <>
                <Button size="sm" variant="primary" testId="pdf-fallback-open" onClick={() => void actOnThreadFile(threadId!, openPath!, 'open')}>Open</Button>
                <Button size="sm" variant="ghost" testId="pdf-fallback-reveal" onClick={() => void actOnThreadFile(threadId!, openPath!, 'reveal')}>{osLabels().reveal}</Button>
              </>
            )}
            {!canOpenExternally && onSave && (
              <Button size="sm" variant="primary" testId="pdf-fallback-save" onClick={onSave}>Save PDF</Button>
            )}
          </div>
        )}
      </div>
    )
  }

  if (error) {
    return (
      <div testId="pdf-error" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 }}>
        <ProblemLine error={error} action="open the PDF" retry={() => setAttempt((n) => n + 1)} />
        {canOpenExternally && (
          <Button size="sm" variant="ghost" testId="pdf-error-open" onClick={() => void actOnThreadFile(threadId!, openPath!, 'open')}>Open in system viewer</Button>
        )}
        {!canOpenExternally && onSave && (
          <Button size="sm" variant="ghost" testId="pdf-error-save" onClick={onSave}>Save PDF</Button>
        )}
      </div>
    )
  }

  if (!url) {
    return (
      <div testId="pdf-loading" style={{ display: 'flex', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <Label color={t.textSecondary} size={13}>Loading PDF…</Label>
      </div>
    )
  }

  return <PdfFrame id={frameId} url={url} onFailed={setError} />
}

function PdfFrame({ id, url, onFailed }: { id: string; url: string; onFailed: (error: Error) => void }) {
  const renderer = useGpuixRequired()
  const ref = useRef<PublicInstance | null>(null)
  const layer = useWebLayer()
  const t = useTheme()
  const themeRef = useRef(visualTheme(t))
  themeRef.current = visualTheme(t)
  const readyRef = useRef(false)
  const placeRef = useRef<() => void>(() => {})
  const docKeys = useContext(DocumentKeys)

  useEffect(() => {
    if (!docKeys) return
    const handler = (event: DocumentKey) => {
      const m = event.modifiers
      if (m?.cmd || m?.ctrl || m?.alt) return false
      const key = event.key?.toLowerCase()
      if (!key || !PDF_NAV_KEYS.has(key) || !readyRef.current) return false
      webHost.send(id, { kind: 'koko-pdf-key', key, shift: !!m?.shift })
      return true
    }
    docKeys.current = handler
    return () => { if (docKeys.current === handler) docKeys.current = null }
  }, [docKeys, id])

  useEffect(() => {
    const node = ref.current
    if (!node) return
    let latest: ElementBoundsEvent | undefined
    let generation = 0
    placeRef.current = () => {
      const rect = latest?.rect
      const clip = latest?.clippedRect
      if (!rect || !clip || !readyRef.current || clip.width <= 0 || clip.height <= 0) {
        webHost.hide(id)
        return
      }
      webHost.place(
        id,
        rect,
        clip,
        { width: rect.width, height: rect.height, scale: 1, left: 0, top: 0, roundedClips: latest?.roundedClips, panel: true },
        true,
        layer,
      )
    }
    const stop = webHost.subscribe((event) => {
      if (event.id !== id || (event.generation !== undefined && event.generation !== generation)) return
      if (event.type === 'created' || event.type === 'loaded') {
        readyRef.current = true
        placeRef.current()
        webHost.theme(id, themeRef.current)
      }
      if (event.type === 'failed' || event.type === 'terminated') {
        onFailed(new Error(event.message ?? 'The PDF viewer stopped responding.'))
      }
    })
    const stopBounds = observeElementBounds(renderer, node.id, (next) => {
      latest = next
      placeRef.current()
    })
    try {
      generation = webHost.create(id, url, 'file')
    } catch (e) {
      onFailed(asError(e))
    }
    return () => {
      stopBounds()
      stop()
      readyRef.current = false
      webHost.destroy(id)
    }
  }, [renderer, id, url, layer, onFailed])

  useEffect(() => {
    if (readyRef.current) webHost.theme(id, themeRef.current)
  }, [id, t])

  return (
    <div ref={ref} testId="pdf-frame"
      // Windows precision touchpad pans reach GPUI directly. WebView2 already gets native wheel messages.
      onScroll={process.platform === 'win32' ? (event) => {
        if (!readyRef.current || !event.precise || event.modifiers?.ctrl) return
        webHost.send(id, { kind: 'koko-pdf-scroll', x: -(event.deltaX ?? 0), y: -(event.deltaY ?? 0) })
      } : undefined}
      style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0, ...WEB_SURFACE_HOST }}>
      <WebSurface id={id} />
    </div>
  )
}
