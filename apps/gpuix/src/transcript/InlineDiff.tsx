import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { N } from '../nav/glyphs.ts'
import { memo, useMemo, useRef, useState } from 'react'
import { Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Button } from '../kit/Button.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { CopyAction } from './bubble.tsx'
import { DiffChunk } from './DiffChunk.tsx'
import { T } from './glyphs.ts'
import { CODE } from './kit.tsx'
import { patchOffsets, patchSummary } from './patchInfo.ts'
import { useTranscriptRowLease } from './Window.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'

export const InlineDiffHeader = memo(function InlineDiffHeader({ text, wrap, onWrap, collapsed, onCollapse, expanded, onExpand, chunks }: {
  text: string
  wrap: boolean
  onWrap: () => void
  collapsed: boolean
  onCollapse: () => void
  expanded: boolean
  onExpand?: () => void
  chunks: string[]
}) {
  const t = useTheme()
  const [full, setFull] = useState(false)
  useTranscriptRowLease(full)
  const { added, removed, name, directory } = useMemo(() => patchSummary(text), [text])
  return <div testId="code-header" style={{ display: 'flex', alignItems: 'center', minWidth: 0, gap: 6, paddingLeft: 6, paddingRight: 8, minHeight: 40, backgroundColor: t.codeSurface, borderTopLeftRadius: CODE.radius, borderTopRightRadius: CODE.radius, borderBottomLeftRadius: collapsed ? CODE.radius : 0, borderBottomRightRadius: collapsed ? CODE.radius : 0 }}>
    <div role="button" testId="diff-toggle" tabIndex={0} aria-expanded={!collapsed} aria-label={(collapsed ? 'Expand ' : 'Collapse ') + name}
      onClick={onCollapse} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); onCollapse() } }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32, minWidth: 0, flexGrow: 1, flexShrink: 1, paddingLeft: 6, cursor: 'pointer', borderRadius: 6, hover: { backgroundColor: t.hover } }}>
      <Icon source={collapsed ? T.chevronRight : T.chevronDown} color={t.textSecondary} size={13} />
      <Icon source={T.file} color={t.link} size={15} />
      <Label color={t.text} size={13} weight={500} truncate>{name}</Label>
      {!!directory && <Label color={t.textTertiary} size={12} truncate style={{ flexShrink: 1, minWidth: 0 }}>{directory}</Label>}
    </div>
    <Label color={t.green} size={12}>{'+' + added}</Label>
    <Label color={t.red} size={12}>{'−' + removed}</Label>
    {expanded && !collapsed && onExpand && <Button testId="code-expand" variant="ghost" size="sm" onClick={onExpand}>Show less</Button>}
    {!collapsed && <IconButton testId="code-wrap" label={wrap ? 'Disable line wrap' : 'Wrap lines'} icon={T.textWrap} motion="wrapLines" glyph={13} size="sm" active={wrap} onClick={onWrap} />}
    <CopyAction text={text} testId="code-copy" />
    <IconButton testId="diff-full" label="Open full diff" icon={T.expand} motion="openFullDiff" glyph={14} size="sm" onClick={() => setFull(true)} />
    {full && <FullPatch chunks={chunks} wrap={wrap} text={text} title={name} close={() => setFull(false)} />}
  </div>
})

function FullPatch({ chunks, text, wrap, title, close }: { chunks: string[]; text: string; wrap: boolean; title: string; close: () => void }) {
  const { height, width } = useNativeWindowSize()
  const t = useTheme()
  const renderer = useGpuixRequired()
  const list = useRef<PublicInstance | null>(null)
  const [current, setCurrent] = useState(0)
  // Give each hunk its own scroll target while keeping long hunks virtualized.
  const { parts, offsets, hunks } = useMemo(() => {
    const parts = chunks.flatMap(chunk => chunk.split(/(?<=\n)(?=@@ )/))
    const hunks = parts.flatMap((part, i) => part.startsWith('@@ ') ? [i] : [])
    return { parts, offsets: patchOffsets(parts), hunks }
  }, [chunks])
  const jump = (index: number) => {
    const target = hunks[index]
    if (target == null || !list.current) return
    renderer.scrollToItem?.(list.current.id, target)
    setCurrent(index)
  }
  return <Dialog width={Math.min(960, width - 32)} onClose={close} testId="diff-dialog">
    <DialogHeader title={title} onClose={close} />
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', paddingRight: 16, gap: 6 }}>
      {hunks.length > 1 && <>
        <Label color={t.textSecondary} size={12}>{'Hunk ' + (current + 1) + ' of ' + hunks.length}</Label>
        <IconButton testId="diff-prev" label="Previous hunk" icon={N.arrowUp} motion="prevHunk" size="sm" disabled={current === 0} onClick={() => jump(current - 1)} />
        <IconButton testId="diff-next" label="Next hunk" icon={N.arrowDown} motion="nextHunk" size="sm" disabled={current >= hunks.length - 1} onClick={() => jump(current + 1)} />
      </>}
      <CopyAction text={text} />
    </div>
    <virtual-list ref={list} style={{ height: Math.max(120, height - 200) }} estimatedItemHeight={420} overdraw={240}>
      {parts.map((chunk, i) => <DiffChunk key={i} text={chunk} start={offsets[i]} wrap={wrap} first={i === 0} last={i === parts.length - 1} />)}
    </virtual-list>
  </Dialog>
}
