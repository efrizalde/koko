// Rich Markdown preview for a changed Markdown file (#302): the rendered
// document at the diff's after revision (the last version for a deleted
// file), read through the same diff-blob route image compare uses. The raw
// patch stays one tap away in Source, where line comments live. A preview
// that cannot load says so and leaves Source as the way in, never a blank.
import { memo, useEffect, useState } from 'react'
import type { FileChange } from '../../../../packages/koko-client/src/types.ts'
import { threadClientOrNull } from '../state.ts'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { diffBlobUrl } from './binaryDiffInfo.ts'
import { LoadingLines } from './loading.tsx'

type Loaded = { kind: 'ready'; source: string } | { kind: 'unavailable' }

export const MarkdownDiff = memo(function MarkdownDiff({ threadId, file, from, to }: {
  threadId: string
  file: Pick<FileChange, 'path' | 'old_path' | 'status' | 'repo'>
  from: string | null | undefined
  to: string | null | undefined
}) {
  const t = useTheme()
  const deleted = file.status === 'deleted'
  const rev = deleted ? from : to
  const path = deleted ? (file.old_path ?? file.path) : file.path
  const [loaded, setLoaded] = useState<Loaded | null>(null)

  useEffect(() => {
    setLoaded(null)
    if (!rev) {
      setLoaded({ kind: 'unavailable' })
      return
    }
    const client = threadClientOrNull(threadId)
    if (!client) {
      setLoaded({ kind: 'unavailable' })
      return
    }
    const controller = new AbortController()
    let active = true
    void client.fetch(diffBlobUrl(threadId, rev, path, { repo: file.repo ?? undefined }), { signal: controller.signal })
      .then(async (res) => {
        if (!active) return
        if (!res.ok) {
          setLoaded({ kind: 'unavailable' })
          return
        }
        const source = await res.text()
        if (active) setLoaded({ kind: 'ready', source })
      })
      .catch(() => {
        if (active && !controller.signal.aborted) setLoaded({ kind: 'unavailable' })
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [threadId, rev, path, file.repo])

  if (!loaded) {
    return <div style={{ padding: 8 }}><LoadingLines lines={3} testId={`dock-markdown-loading-${file.path}`} /></div>
  }
  if (loaded.kind === 'unavailable') {
    return <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>Preview unavailable. Switch to Source to see the diff.</Label>
  }
  return <div testId={`dock-markdown-diff-${file.path}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}>
    {deleted && <Label color={t.textTertiary} size={11}>Deleted file. Showing the last version.</Label>}
    {loaded.source.trim()
      ? <FencedMarkdown threadId={threadId} style={{ userSelect: 'text' }} source={loaded.source} theme={cachedMarkdownTheme(t)} />
      : <Label color={t.textSecondary} size={11}>This file is empty.</Label>}
  </div>
})
