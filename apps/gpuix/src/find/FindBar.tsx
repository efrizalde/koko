// Find in thread (#297): the bar. The file editor's find bar (`dock/FileEditor.tsx`) on a small card at the transcript's top
// trailing corner, so the transcript under it never moves or re-lays out. It opens and closes instantly (⌘F is used many
// times a day). Enter / ⇧Enter step, Escape closes; ⌘G / ⇧⌘G work anywhere in the pane (`find/keys.ts`).
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef } from 'react'
import { SearchField } from '../kit/SearchField.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { alpha, destructive } from '../transcript/kit.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { usePaneId } from '../state.ts'
import { closeFind, findCount, setFindQuery, stepFind, useFind } from './store.ts'

/** Room the bar takes at the top of the transcript: a match is never scrolled under it. */
export const FIND_BAR_CLEARANCE = 56

export function FindBar() {
  const t = useTheme()
  const g = useGlass()
  const renderer = useGpuixRequired()
  const paneId = usePaneId()
  const query = useFind((s) => s?.query ?? '')
  const focusGeneration = useFind((s) => s?.focusGeneration ?? 0)
  const count = useFind((s) => (s ? findCount(s) : ''))
  const failed = useFind((s) => s?.status === 'failed')
  const hits = useFind((s) => (s?.searched === s?.query ? s?.hits.length ?? 0 : 0))
  const field = useRef<PublicInstance | null>(null)
  // ⌘F focuses the field and selects what it holds, so typing replaces the last query.
  useEffect(() => {
    const id = field.current?.id
    if (id == null) return
    renderer.focusElement?.(id)
    const length = query.length
    if (length) try { (renderer as { setInputSelection?: (id: number, start: number, end: number, reversed: boolean) => void }).setInputSelection?.(id, 0, length, false) } catch { /* typing raced the selection */ }
  }, [focusGeneration, renderer])
  const close = () => closeFind(paneId)
  return (
    <div
      testId="thread-find-bar"
      // The field shows the query: keep the transcript's wash off the bar itself.
      highlight={[]}
      backdrop={frostBackdrop(g, 'pills', 12)}
      style={{
        position: 'absolute', top: 8, right: 16, display: 'flex', alignItems: 'center', gap: 4, height: 40, paddingLeft: 6, paddingRight: 4,
        borderRadius: 12, borderWidth: 1, borderColor: g.on ? g.pillRim : t.border,
        backgroundColor: frostFill(g, 'pills', t.v('--color-background-elevated-primary-opaque')),
        ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 2, blurRadius: 8, spreadRadius: -2, color: alpha('#000000', t.variant === 'dark' ? 0.4 : 0.12) } }),
      }}
    >
      <GlassEdge radius={12} color={g.frostHighlight} />
      <SearchField ref={field} testId="thread-find-field" label="Find in thread" placeholder="Find" size="md" width={220} value={query}
        interceptKeys={['escape']}
        onChange={(value) => setFindQuery(paneId, value)}
        onSubmit={(event) => { stepFind(paneId, !!event.modifiers?.shift) }}
        onKeyDown={(event) => { if (event.key === 'escape') { event.preventDefault(); close() } }} />
      {/* A fixed minimum, so "9 of 41" → "10 of 41" never shifts the buttons. */}
      <div testId="thread-find-count" style={{ display: 'flex', minWidth: 72, maxWidth: 200, paddingLeft: 4, paddingRight: 2 }}>
        <Label color={failed ? destructive(t, 0.9) : t.textSecondary} size={12} truncate>{count}</Label>
      </div>
      <IconButton testId="thread-find-previous" icon={N.arrowUp} label="Previous match" disabled={!hits} onClick={() => stepFind(paneId, true)} />
      <IconButton testId="thread-find-next" icon={N.arrowDown} label="Next match" disabled={!hits} onClick={() => stepFind(paneId, false)} />
      <IconButton testId="thread-find-close" icon={N.x} label="Close find" onClick={close} />
    </div>
  )
}
