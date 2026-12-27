// "Report a problem", the review step: the exact GitHub issue text (already stripped of paths, names, e-mail addresses and tokens by
// `problems/report.ts`), editable. Screenshots can be staged here by picking files or pasting an image; they stay in this dialog's
// memory, listed by name so each can be checked and removed, and leave the computer only when the person copies an image out or
// attaches it where they post. Closing the dialog discards them. Nothing leaves the computer until "Open on GitHub", which opens
// the prefilled issue in the browser, or "Copy report".
import { useGpuix, useWindowSize } from '@gpuix/react'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { useEffect, useRef, useState } from 'react'
import {
  MAX_STAGED_REPORT_IMAGE_BYTES,
  MAX_STAGED_REPORT_IMAGES,
  reportClipboardText,
  reportIssueUrl,
  reportWithStagedImages,
  stagedImageName,
  stagedImageSize,
  unrecognizedEventsSection,
  type ProblemReport,
} from '../../../../packages/koko-client/src/report.ts'
import type { UnrecognizedEventEntry } from '../../../../packages/koko-client/src/types.ts'
import { getClient } from '../state.ts'
import { contentHash } from '../composer/attached.ts'
import { clipboardAttachments, EMPTY_IMAGE_NOTICE } from '../composer/clipboard.ts'
import { isStrayPaste } from '../composer/strayTyping.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { copyImage, sniffImage } from '../platform/files.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { openExternal } from '../settings/external.ts'
import { Label, useTheme } from '../ui.tsx'
import { reportProblemSpoken, type ReportProblemAction } from './reportProblemSpoken.ts'

/** One staged screenshot: its bytes in memory only, named for the dialog; the report calls it `screenshot-N`. */
interface StagedImage {
  hash: string
  name: string
  mediaType: string
  data: Uint8Array
}

export function ReportProblem({ draft, close }: { draft: ProblemReport; close: () => void }) {
  return (
    <Dialog onClose={close} width={560} testId="report-problem">
      <ReportSheet draft={draft} close={close} />
    </Dialog>
  )
}

function ReportSheet({ draft, close }: { draft: ProblemReport; close: () => void }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const exit = useDialogClose()
  const [title, setTitle] = useState(draft.title)
  const [body, setBody] = useState(draft.body)
  const [staged, setStaged] = useState<StagedImage[]>([])
  // Unrecognized provider events captured on this machine. They join the report only when the
  // person adds them here, landing in the editable body where they can be checked or removed.
  const [diagnostics, setDiagnostics] = useState<UnrecognizedEventEntry[]>([])
  const [diagnosticsAdded, setDiagnosticsAdded] = useState(false)
  const [spoken, setSpoken] = useState<ReportProblemAction | null>(null)
  useEffect(() => {
    let live = true
    void getClient()
      ?.call('diagnostics.unrecognized', {})
      .then((result) => {
        if (!live) return
        const entries = result.entries ?? []
        setDiagnostics(entries)
        if (entries.length) setSpoken({ kind: 'diagnostics', count: entries.length })
      })
      .catch(() => {
        // An older daemon has no diagnostics to offer.
      })
    return () => {
      live = false
    }
  }, [])
  const addDiagnostics = () => {
    const section = unrecognizedEventsSection(diagnostics)
    if (!section) return
    setBody((current) => `${current.trimEnd()}\n\n${section}`)
    setDiagnosticsAdded(true)
    setSpoken({ kind: 'diagnostics-added' })
  }
  const stagedRef = useRef(staged)
  stagedRef.current = staged
  // The whole issue fits on screen when the window allows (it starts with the caret at the end, which scrolls a taller text to its last lines).
  const window = useWindowSize({ intervalMs: 250 })
  const rows = Math.max(8, Math.min(28, Math.floor((window.height - 330) / 19)))
  const dismiss = () => (exit ? exit() : close())
  const composed = () => reportWithStagedImages({ title: title.trim(), body }, staged.map((image) => ({ mediaType: image.mediaType, bytes: image.data.byteLength })))

  /** Stage image bytes, or say why not: a duplicate, past the count, or past the size. The bytes never leave this state. */
  const stage = (name: string, data: Uint8Array): boolean => {
    const mediaType = sniffImage(data)
    if (!mediaType) {
      toast.error(`${name} is not an image Koko can stage.`)
      return false
    }
    if (data.byteLength > MAX_STAGED_REPORT_IMAGE_BYTES) {
      toast.error(`${name} is larger than ${stagedImageSize(MAX_STAGED_REPORT_IMAGE_BYTES)} and was not staged.`)
      return false
    }
    const hash = contentHash(data)
    if (stagedRef.current.some((image) => image.hash === hash)) {
      toast.success('That screenshot is already staged')
      return false
    }
    if (stagedRef.current.length >= MAX_STAGED_REPORT_IMAGES) {
      toast.error(`At most ${MAX_STAGED_REPORT_IMAGES} screenshots can be staged. Remove one first.`)
      return false
    }
    const next = [...stagedRef.current, { hash, name, mediaType, data }]
    stagedRef.current = next
    setStaged(next)
    setSpoken({ kind: 'staged', name: stagedImageName(next.length - 1, mediaType), count: next.length })
    return true
  }
  const stageRef = useRef(stage)
  stageRef.current = stage

  const stagePaths = async (paths: readonly string[]) => {
    for (const file of paths) {
      try {
        stageRef.current(path.basename(file), await readFile(file))
      } catch (error) {
        toastProblem(error, { action: `stage ${path.basename(file)}` })
      }
    }
  }
  const stagePathsRef = useRef(stagePaths)
  stagePathsRef.current = stagePaths

  const pick = async () => {
    const paths = await renderer?.promptForPaths?.({ files: true, multiple: true, prompt: 'Add screenshots' })
    if (paths?.length) await stagePaths(paths)
  }

  // Pasting an image anywhere in the dialog stages it. The handler never consumes the chord, so pasted text still reaches
  // the focused field exactly as it would without this listener.
  useEffect(
    () =>
      addWindowKeyHandler((event) => {
        if (!isStrayPaste(event) || !renderer) return false
        try {
          const payload = clipboardAttachments(renderer)
          if (payload.emptyImage) toast.error(EMPTY_IMAGE_NOTICE)
          else if (payload.paths.length) void stagePathsRef.current(payload.paths)
          else if (payload.image) stageRef.current(payload.image.name ?? 'Pasted image', payload.image.data)
        } catch {
          // No readable clipboard image: the paste belongs to the field.
        }
        return false
      }),
    [renderer],
  )

  // The fallback when GitHub cannot be opened: the identical redacted text, screenshots counted, for pasting into an issue by hand.
  const copy = () => {
    writeClipboardText(reportClipboardText(composed())).then(
      () => toast.success(staged.length ? 'Report copied. Copy each screenshot below to attach it.' : 'Report copied'),
      (error) => toastProblem(error, { action: 'copy the report' }),
    )
  }
  const copyStaged = (image: StagedImage, index: number) => {
    try {
      copyImage(renderer, image.data)
      toast.success(`${stagedImageName(index, image.mediaType)} copied. Paste it where you post the report.`)
    } catch (error) {
      toastProblem(error, { action: 'copy the screenshot' })
    }
  }
  const open = () => {
    openExternal(reportIssueUrl(composed())).then(dismiss, (error) => toastProblem(error, { action: 'open GitHub' }))
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 16 }}>
      <div role="status" aria-live="polite" aria-label={reportProblemSpoken(spoken)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Label color={t.text} size={17} lineHeight={22} weight={600}>Report a problem</Label>
      <TextField testId="report-title" label="Title" value={title} onChange={setTitle} width="100%" />
      <TextArea testId="report-body" label="Details" value={body} onChange={setBody} minRows={Math.min(rows, Math.max(8, draft.body.split('\n').length))} maxRows={rows} width="100%" style={{ fontSize: 12 }} />
      {diagnostics.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Label color={t.text} size={13} weight={600}>{`Unrecognized provider events (${diagnostics.length})`}</Label>
            <Button testId="report-add-diagnostics" variant="ghost" size="sm" disabled={diagnosticsAdded} onClick={addDiagnostics}>{diagnosticsAdded ? 'Added' : 'Add to report'}</Button>
          </div>
          <Label color={t.textSecondary} size={12} lineHeight={16}>
            Event types your harnesses sent that Koko does not map yet, with redacted samples. They are not included unless you add them, and you can edit or remove the added text above before sending.
          </Label>
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Label color={t.text} size={13} weight={600}>{staged.length ? `Screenshots (${staged.length})` : 'Screenshots'}</Label>
          <Button testId="report-add-screenshots" variant="ghost" size="sm" onClick={() => void pick()}>Add screenshots</Button>
        </div>
        <Label color={t.textSecondary} size={12} lineHeight={16}>
          Paste an image or add files. Screenshots stay on this computer until you copy one out or attach it where you post, and closing this dialog discards them. Check each one before sharing: it can show private conversation.
        </Label>
        {staged.map((image, index) => (
          <div key={image.hash} testId={`report-screenshot-${index}`} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={12} truncate>{`${stagedImageName(index, image.mediaType)} · ${image.name} · ${stagedImageSize(image.data.byteLength)}`}</Label>
            </div>
            <Button testId={`report-screenshot-copy-${index}`} variant="ghost" size="sm" onClick={() => copyStaged(image, index)}>Copy image</Button>
            <Button testId={`report-screenshot-remove-${index}`} variant="ghost" size="sm" danger onClick={() => { const next = stagedRef.current.filter((item) => item.hash !== image.hash); stagedRef.current = next; setStaged(next); setSpoken({ kind: 'removed', name: stagedImageName(index, image.mediaType), count: next.length }) }}>Remove</Button>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button testId="report-copy" variant="ghost" disabled={!title.trim()} onClick={copy}>Copy report</Button>
        <Button testId="report-cancel" variant="secondary" onClick={dismiss}>Cancel</Button>
        <Button testId="report-open" variant="primary" disabled={!title.trim()} onClick={open}>Open on GitHub</Button>
      </div>
    </div>
  )
}
