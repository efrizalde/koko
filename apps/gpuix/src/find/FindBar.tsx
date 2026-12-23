// Find in thread (#297, #559): the bar and its results. The file editor's find bar (`dock/FileEditor.tsx`) on a small
// card at the transcript's top trailing corner, so the transcript under it never moves or re-lays out. It opens and
// closes instantly (⌘F is used many times a day). Enter / ⇧Enter step, Escape closes; ⌘G / ⇧⌘G work anywhere in the
// pane (`find/keys.ts`). Results list every match the daemon found in the whole history (role, when, context);
// picking one jumps to the original message. A date range narrows the search, alone or with a keyword.
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import type { ThreadFindHit } from '../../../../packages/koko-client/src/types.ts'
import { SearchField } from '../kit/SearchField.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { alpha, destructive } from '../transcript/kit.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { usePaneId } from '../state.ts'
import { closeFind, findCount, findDay, findKey, hasFindCriteria, loadMoreFind, selectFind, setFindDates, setFindQuery, stepFind, useFind } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

/** Room the bar takes at the top of the transcript: a match is never scrolled under it. */
export const FIND_BAR_CLEARANCE = 56
/** Result rows drawn at once; more reveal (or load) on demand. */
const RENDER_PAGE = 50

const roleLabel = (hit: ThreadFindHit): string =>
  hit.role === 'user' ? 'You' : hit.role === 'tool' ? 'Tool' : hit.part === 'reasoning' ? 'Assistant · reasoning' : hit.part === 'tool_input' ? 'Tool input' : hit.part === 'tool_output' ? 'Tool result' : 'Assistant'

const whenLabel = (hit: ThreadFindHit): string => {
  if (!hit.at) return ''
  const at = new Date(hit.at)
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

/** One inclusive day, `YYYY-MM-DD`, committed when it is a real day or cleared. */
function DateField({ label, testId, value, onCommit, onEscape }: { label: string; testId: string; value: string; onCommit: (day: string) => void; onEscape: () => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const invalid = !!text && !findDay(text)
  return (
    <TextField testId={testId} label={label} placeholder="YYYY-MM-DD" size="sm" width={104} mono invalid={invalid} value={text}
      interceptKeys={['escape']}
      onChange={(next) => { setText(next); if (!next || findDay(next)) onCommit(next) }}
      onKeyDown={(event) => { if (event.key === 'escape') { event.preventDefault(); onEscape() } }} />
  )
}

export function FindBar() {
  const t = useTheme()
  const g = useGlass()
  const renderer = useGpuixRequired()
  const paneId = usePaneId()
  const query = useFind((s) => s?.query ?? '')
  const from = useFind((s) => s?.from ?? '')
  const to = useFind((s) => s?.to ?? '')
  const focusGeneration = useFind((s) => s?.focusGeneration ?? 0)
  const count = useFind((s) => (s ? findCount(s) : ''))
  const failed = useFind((s) => s?.status === 'failed')
  const session = useFind((s) => s)
  const [renderCap, setRenderCap] = useState(RENDER_PAGE)
  const field = useRef<PublicInstance | null>(null)
  const occludeRef = useWebOcclusionRef(12)
  // ⌘F focuses the field and selects what it holds, so typing replaces the last query.
  useEffect(() => {
    const id = field.current?.id
    if (id == null) return
    renderer.focusElement?.(id)
    const length = query.length
    if (length) try { (renderer as { setInputSelection?: (id: number, start: number, end: number, reversed: boolean) => void }).setInputSelection?.(id, 0, length, false) } catch { /* typing raced the selection */ }
  }, [focusGeneration, renderer])
  const close = () => closeFind(paneId)
  const searchedCurrent = !!session && session.searchedKey === findKey(session.query, session.from, session.to)
  const hits = searchedCurrent ? session.hits : []
  const shown = hits.slice(0, renderCap)
  const moreShown = shown.length < hits.length
  const moreLoaded = searchedCurrent && session.truncated
  const total = searchedCurrent ? session.total : null
  return (
    <div
      ref={occludeRef}
      testId="thread-find-bar"
      // The field shows the query: keep the transcript's wash off the bar itself.
      highlight={[]}
      backdrop={frostBackdrop(g, 'pills', 12)}
      style={{
        position: 'absolute', top: 8, right: 16, display: 'flex', flexDirection: 'column', gap: 4, width: 440, maxWidth: '92%',
        paddingTop: 4, paddingBottom: 4, paddingLeft: 6, paddingRight: 4,
        borderRadius: 12, borderWidth: 1, borderColor: g.on ? g.pillRim : t.border,
        backgroundColor: frostFill(g, 'pills', t.v('--color-background-elevated-primary-opaque')),
        ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 2, blurRadius: 8, spreadRadius: -2, color: alpha('#000000', t.variant === 'dark' ? 0.4 : 0.12) } }),
      }}
    >
      <GlassEdge radius={12} color={g.frostHighlight} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, height: 32 }}>
        <SearchField ref={field} testId="thread-find-field" label="Find in thread" placeholder="Find" size="md" width={220} value={query}
          interceptKeys={['escape']}
          onChange={(value) => { setRenderCap(RENDER_PAGE); setFindQuery(paneId, value) }}
          onSubmit={(event) => { stepFind(paneId, !!event.modifiers?.shift) }}
          onKeyDown={(event) => { if (event.key === 'escape') { event.preventDefault(); close() } }} />
        {/* A fixed minimum, so "9 of 41" → "10 of 41" never shifts the buttons. */}
        <div testId="thread-find-count" role="status" aria-live="polite" style={{ display: 'flex', minWidth: 72, maxWidth: 200, paddingLeft: 4, paddingRight: 2, flexGrow: 1 }}>
          <Label color={failed ? destructive(t, 0.9) : t.textSecondary} size={12} truncate>{count}</Label>
        </div>
        <IconButton testId="thread-find-previous" icon={A.findPrev} label="Previous match" disabled={!hits.length} onClick={() => stepFind(paneId, true)} />
        <IconButton testId="thread-find-next" icon={A.findNext} label="Next match" disabled={!hits.length} onClick={() => stepFind(paneId, false)} />
        <IconButton testId="thread-find-close" icon={N.x} label="Close find" onClick={close} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 2 }}>
        <Label color={t.textTertiary} size={11}>From</Label>
        <DateField label="Find from date" testId="thread-find-from" value={from} onEscape={close}
          onCommit={(day) => { setRenderCap(RENDER_PAGE); setFindDates(paneId, day, to) }} />
        <Label color={t.textTertiary} size={11}>To</Label>
        <DateField label="Find to date" testId="thread-find-to" value={to} onEscape={close}
          onCommit={(day) => { setRenderCap(RENDER_PAGE); setFindDates(paneId, from, day) }} />
        {hasFindCriteria(query, from, to) && searchedCurrent && session?.status === 'done' && (
          <Label color={t.textTertiary} size={11} truncate>
            {total == null ? `Showing ${shown.length} of ${hits.length}${moreLoaded ? '+' : ''}` : `Showing ${shown.length} of ${total}`}
          </Label>
        )}
      </div>
      {hits.length > 0 && (
        <div testId="thread-find-results" style={{ display: 'flex', flexDirection: 'column', maxHeight: 320, overflowY: 'scroll', paddingRight: 2 }}>
          {shown.map((hit, index) => (
            <div key={`${hit.seq}-${hit.part}-${hit.item_id}-${hit.offset}-${index}`} testId={`thread-find-result-${index}`}
              role="button" tabIndex={0} aria-label={`${roleLabel(hit)}: ${hit.snippet}`}
              onClick={() => selectFind(paneId, index)}
              onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') { event.preventDefault(); selectFind(paneId, index) } }}
              style={{
                display: 'flex', flexDirection: 'column', gap: 1, paddingTop: 5, paddingBottom: 5, paddingLeft: 8, paddingRight: 8,
                borderRadius: 8, cursor: 'pointer',
                ...(index === (session?.index ?? -1) ? { backgroundColor: t.buttonSecondaryHover } : { hover: { backgroundColor: t.buttonSecondary } }),
              }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <Label color={t.textSecondary} size={11} weight={500}>{roleLabel(hit)}</Label>
                {!!whenLabel(hit) && <Label color={t.textTertiary} size={11}>{whenLabel(hit)}</Label>}
              </div>
              <Label color={t.text} size={12} lineHeight={16} truncate>{hit.snippet}</Label>
            </div>
          ))}
          {(moreShown || moreLoaded) && (
            <div testId="thread-find-more" role="button" tabIndex={0}
              onClick={() => { if (moreShown) setRenderCap((cap) => cap + RENDER_PAGE); else { setRenderCap((cap) => cap + RENDER_PAGE); loadMoreFind(paneId) } }}
              onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') { event.preventDefault(); if (moreShown) setRenderCap((cap) => cap + RENDER_PAGE); else loadMoreFind(paneId) } }}
              style={{ display: 'flex', paddingTop: 6, paddingBottom: 6, paddingLeft: 8, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondary } }}>
              <Label color={t.link} size={12}>{session?.paging ? 'Loading…' : total == null ? 'Show more results' : `Show more (${total - ((session?.hitsOffset ?? 0) + hits.length)} more)`}</Label>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
