// Find on page (#439): a quiet strip under the preview chrome, the thread find bar's anatomy at preview
// scale. Enter / Shift+Enter step, Escape closes and clears the highlights (`controls.ts`).
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef } from 'react'
import { SearchField } from '../kit/SearchField.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { closePreviewFind, findCountLabel, setPreviewFindQuery, stepPreviewFind } from './controls.ts'
import { usePreview } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

export function PreviewFindBar({ threadId }: { threadId: string }) {
  const t = useTheme(), s = usePreview(threadId), renderer = useGpuixRequired()
  const field = useRef<PublicInstance | null>(null)
  const query = s.findQuery ?? '', total = s.findTotal ?? 0
  // Opening (or pressing the shortcut again) focuses the field and selects the query, so typing replaces it.
  useEffect(() => {
    const id = field.current?.id
    if (id == null) return
    renderer.focusElement?.(id)
    if (query.length) try { (renderer as { setInputSelection?: (id: number, start: number, end: number, reversed: boolean) => void }).setInputSelection?.(id, 0, query.length, false) } catch { /* typing raced the selection */ }
  }, [s.findFocus, renderer])
  if (!s.findOpen) return null
  return <div testId="preview-find-bar" style={{ display: 'flex', alignItems: 'center', gap: 4, height: 36, flexShrink: 0, paddingLeft: 8, paddingRight: 6, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    <SearchField ref={field} testId="preview-find-field" label="Find on page" placeholder="Find" size="sm" width={180} value={query}
      interceptKeys={['escape']}
      onChange={value => setPreviewFindQuery(threadId, value)}
      onSubmit={event => stepPreviewFind(threadId, event.modifiers?.shift ? -1 : 1)}
      onKeyDown={event => { if (event.key === 'escape') { event.preventDefault(); closePreviewFind(threadId) } }} />
    <div testId="preview-find-count" role="status" aria-live="polite" style={{ display: 'flex', minWidth: 64, paddingLeft: 4, paddingRight: 2 }}>
      <Label color={query && !total ? t.red : t.textSecondary} size={12} truncate>{findCountLabel(query, s.findActive ?? 0, total)}</Label>
    </div>
    <div style={{ flexGrow: 1 }} />
    <IconButton testId="preview-find-previous" icon={A.previousMatch} motion="findPrev" size="sm" label="Previous match" disabled={!total} onClick={() => total && stepPreviewFind(threadId, -1)} />
    <IconButton testId="preview-find-next" icon={A.nextMatch} motion="findNext" size="sm" label="Next match" disabled={!total} onClick={() => total && stepPreviewFind(threadId, 1)} />
    <IconButton testId="preview-find-close" icon={N.x} motion="closeFind" size="sm" label="Close find" onClick={() => closePreviewFind(threadId)} />
  </div>
}
