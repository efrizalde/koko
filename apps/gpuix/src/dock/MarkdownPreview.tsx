import { useMemo, useRef, useState } from 'react'
import path from 'node:path'
import { collectReferenceDefinitions, FencedMarkdown, referenceDefinitionText, splitImages } from '../transcript/markdown.tsx'
import { ThreadImage } from '../transcript/ThreadImage.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { useTheme } from '../ui.tsx'
import { absoluteThreadFile } from '../transcript/threadFiles.ts'
import { imageSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { FrontMatterProperties } from './FrontMatterProperties.tsx'
import { applyEntryEdit, splitFrontMatter, type FmEdit } from './frontMatter.ts'

export function MarkdownPreview({ source, threadId, file, editable = false, onChange }: {
  source: string
  threadId?: string
  file: string
  /** The file can be edited: front-matter properties commit through `onChange` (the file buffer). */
  editable?: boolean
  onChange?: (next: string) => void
}) {
  const t = useTheme()
  // The buffer only notifies on dirty flips, so a second property edit would never re-render this
  // preview from the prop alone: the committed source lives here, and a prop that differs from it
  // is an external change (a disk adopt, a reload) that replaces it.
  const [committed, setCommitted] = useState(source)
  const committedRef = useRef(source)
  const [seen, setSeen] = useState(source)
  if (seen !== source) {
    setSeen(source)
    if (source !== committedRef.current) { committedRef.current = source; setCommitted(source) }
  }
  const doc = useMemo(() => splitFrontMatter(committed), [committed])
  const body = doc ? doc.body : committed
  const definitions = useMemo(() => collectReferenceDefinitions(body), [body])
  const definitionText = useMemo(() => referenceDefinitionText(definitions.values()), [definitions])
  const parts = useMemo(() => splitImages(body, definitions), [body, definitions])
  const base = threadId ? absoluteThreadFile(threadId, file) : null
  const p = /^[a-z]:[\\/]/i.test(base ?? '') ? path.win32 : path.posix
  const apply = (edit: FmEdit): string | null => {
    const fresh = splitFrontMatter(committedRef.current)
    if (!fresh) return 'The front matter changed; reopen the preview to edit it.'
    const result = applyEntryEdit(fresh, edit)
    if (!result.ok) return result.error
    committedRef.current = result.source
    setCommitted(result.source)
    onChange?.(result.source)
    return null
  }
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
    {doc && <FrontMatterProperties doc={doc} editable={editable && !!onChange} onApply={apply} />}
    {parts.map((part, i) => part.kind === 'text' ? <FencedMarkdown key={i} document threadId={threadId} source={part.text} definitions={definitionText} theme={cachedMarkdownTheme(t)} /> :
      <ThreadImage key={i} threadId={threadId ?? null} source={base && imageSource(part.source)?.kind === 'local' && !part.source.startsWith('~/') && !part.source.startsWith('file:') ? p.resolve(p.dirname(base), part.source) : part.source} alt={part.alt} poster={part.poster} isVideo={part.isVideo} />)}
  </div>
}
