// A run: everything the agent did between two pieces of narration, folded into one muted line ("› Edited 2 files ·
// ran 3 commands · read 4 files"), chevron first. While it runs the counts swap in place and the tail shimmers with
// the call in flight. Opened, each call is a verb and a chip on the tree: a file (icon well + name, opens a tab), a
// command (`$ bun test`, shows its output) or a query. Words: `workRun.ts`; grouping: `chunkRuns` (`lib/workChunks.ts`).
//
// Motion is paint-only and fresh-only: a new run fades and rises 4 px (`arrivalTransform`), members arriving in an open
// run do the same 65 ms apart while their connectors draw (`TreeGroup arrive`). History never animates; the key is
// the first block's, so a growing run never remounts. No height reveal: GPUIX has no analytic row heights.
import { memo, useMemo, useRef, useState } from 'react'
import { getFileIconName } from '../shared/lib/kit/fileIcons.ts'
import { toolTarget, toolVisualKind, type ToolTarget } from '../../../../packages/koko-client/src/toolActivity.ts'
import { toolLineCounts } from '../../../../packages/koko-client/src/toolDiff.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { menuFileIcons } from '../native/diff-file-icons.ts'
import { fileIconColors } from '../native/file-icon-colors.ts'
import { useGlass } from '../platform/glass.ts'
import { threadClient, usePaneAccess } from '../state.ts'
import { G } from '../composer/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { openSkillPage, skillNameFromPath, useResolvedSkill } from '../skills/threadSkills.ts'
import { skillChipTip } from './skillChip.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { isImageFile, resolveWorkspaceFile, underWorkspace } from './fileLinks.ts'
import { allowOutsideFile } from './outsideFile.ts'
import { ThreadImagePreview } from './ThreadImage.tsx'
import { FONT_MONO, FONT_UI } from '../theme.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { WorkWindow } from './WorkWindow.tsx'
import { arrivalTransform, ARRIVAL, TICK_GAP, TreeGroup, TreeItem, TreeLines, useTreeSlot, type TreeShape } from '../tree/Tree.tsx'
import { Chevron, destructive, fg, muted, TEXT } from './kit.tsx'
import { Shimmer, SwapOnChange, useFresh } from './motion.tsx'
import { isTaskActive, matchesWork, ToolPanel, toolView, WorkRow, type RowContext } from './rows.tsx'
import { reportError, usePacedAssistant, useRowState, useSavedDisclosure, type ToolBlock } from './store.ts'
import { BoundedMarkdown } from './markdown.tsx'
import { useFindInside, useFindMark, useFindTarget, useOpenForFind } from '../find/mark.ts'
import { foldThoughts, useTranscriptDensity, visibleMembers } from './density.ts'
import { basename, fileLabel, runSummary } from '../../../../packages/koko-client/src/workRun.ts'

/** The summary line: 13 px at 22 px, 2 px above and below. */
const LINE = 22
const PAD = 2
/** Where the run meets a parent's stem (the "Worked for" fold): the chevron's centre. */
export const RUN_ANCHOR = PAD + LINE / 2
/** The chevron's 16 px slot: its 12 px glyph is inset 2. */
export const RUN_TICK_END = 2 - TICK_GAP
/** The open run's stem: down from under the chevron. */
const RUN_STEM: TreeShape = { anchor: RUN_ANCHOR, below: { x: 8, from: RUN_ANCHOR + 6 + TICK_GAP } }
/** Members sit 22 px in; ticks stop short of the verb. */
const MEMBER_INSET = 22
const MEMBER_LINE = 24
const MEMBER_ANCHOR = 1 + MEMBER_LINE / 2

/** One summary row for a run of work (`chunkRuns`). */
export const WorkRunRow = memo(function WorkRunRow({ blocks, ctx, liveThinkingId = null, waiting = false }: { blocks: Block[]; ctx: RowContext; liveThinkingId?: string | null; /** The live turn's newest work, with nothing in flight: the tail reads "thinking". */ waiting?: boolean }) {
  const t = useTheme()
  const saved = useSavedDisclosure()
  const first = blocks[0]!
  const [open, setOpen] = useRowState(`group:${first.id}`, false)
  // Find in thread: a match in one of its members opens the run, and reveals what density hid.
  const findInside = useFindInside(blocks)
  useOpenForFind(findInside, open, setOpen)
  // Density (`density.ts`): filtered modes show only the members that stay (running, failed), expanded, so a failure
  // appears with its error instead of waiting behind the fold.
  const density = useTranscriptDensity()
  const filtered = density !== 'all' && !findInside
  const members = useMemo(() => filtered ? visibleMembers(blocks, density, liveThinkingId) : blocks, [blocks, filtered, density, liveThinkingId])
  const [showThoughts, setShowThoughts] = useRowState('thoughts:' + first.id, false)
  const { rows, count } = useMemo(() => foldThoughts(members, liveThinkingId, showThoughts || !!findInside), [members, liveThinkingId, showThoughts, findInside])
  // Output deltas change block identity but leave the summary's inputs intact.
  const prior = useRef<typeof members>([])
  const summaryMembers = useMemo(() => {
    const old = prior.current
    if (old.length === members.length && members.every((b, i) => {
      const a = old[i]!
      return a === b || (a.kind === 'tool' && b.kind === 'tool' && a.call === b.call &&
        a.isError === b.isError && a.resultUnknown === b.resultUnknown && a.complete === b.complete)
    })) return old
    prior.current = members
    return members
  }, [members])
  const summary = useMemo(() => runSummary(summaryMembers, liveThinkingId, waiting), [summaryMembers, liveThinkingId, waiting])
  const tree = useTreeSlot()
  // Its own entrance only outside an opening group (whose stagger it then follows), and only when it just arrived.
  const fresh = useFresh(first.at)
  const [enter] = useState(() => (fresh && !tree.inTree ? arrivalTransform(ARRIVAL.first) : undefined))
  const tone = muted(t)
  // Everything in the run folded away by density: no row, only the tree's stem continues past it.
  if (filtered && members.length === 0) return <>{tree.lines}</>
  const shown = filtered || open
  return (
    <div paintTransform={tree.rise ?? enter} style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%', paddingTop: PAD, paddingBottom: PAD, minWidth: 0 }}>
      <div testId={`work-run-${first.id}`} onClick={filtered ? undefined : () => setOpen(!open)} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, cursor: filtered ? 'default' : 'pointer' }}>
        {shown && <TreeLines shape={RUN_STEM} />}
        <div style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          {!filtered && <Chevron open={open} size={12} color={muted(t, 0.7)} />}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          {summary.label && (
            // Counts change in place as calls settle: the old words rise out, the new ones in (no blur: a live row).
            <SwapOnChange active={summary.label} blur={false} style={{ flexShrink: 0, justifyContent: 'flex-start' }}>
              <Label color={tone} size={13} lineHeight={LINE} style={{ hover: { color: t.text } }}>{summary.label}</Label>
            </SwapOnChange>
          )}
          {summary.live && (
            <>
              {summary.label && <Dot />}
              <div testId="work-run-live" style={{ display: 'flex', flexShrink: 1, minWidth: 0 }}>
                <Shimmer text={summary.live} color={tone} size={13} lineHeight={LINE} />
              </div>
            </>
          )}
          {summary.failed && (
            <>
              {(summary.label || summary.live) && <Dot />}
              <Label color={destructive(t, 0.8)} size={13} lineHeight={LINE} style={{ flexShrink: 0 }}>{summary.failed}</Label>
            </>
          )}
          {summary.unknown && (
            <>
              {(summary.label || summary.live || summary.failed) && <Dot />}
              <Label color={muted(t)} size={13} lineHeight={LINE} style={{ flexShrink: 0 }}>{summary.unknown}</Label>
            </>
          )}
        </div>
      </div>
      {shown && (
        <div testId={`work-run-panel-${first.id}`} style={{ display: 'flex', flexDirection: 'column', paddingTop: 2, marginLeft: MEMBER_INSET }}>
          {count > 0 && !findInside && (
            <div testId="thoughts-toggle" role="button" tabIndex={0} aria-expanded={showThoughts}
              aria-label={showThoughts ? 'Hide thoughts' : 'Show ' + count + ' thoughts'}
              onClick={() => setShowThoughts(!showThoughts)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); setShowThoughts(!showThoughts) } }}
              style={{ display: 'flex', alignItems: 'center', gap: 6, height: MEMBER_LINE, paddingLeft: 2, cursor: 'pointer' }}>
              <Label color={muted(t)} size={13} lineHeight={MEMBER_LINE} style={{ hover: { color: t.text } }}>{showThoughts ? 'Hide thoughts' : 'Show ' + count + ' thoughts'}</Label>
              <Chevron open={showThoughts} size={12} color={muted(t, 0.55)} />
            </div>
          )}
          <TreeGroup x={8 - MEMBER_INSET} tickEnd={-TICK_GAP} inset={2} open={shown} arrive>
            <WorkWindow count={rows.length} pageSize={10} matches={(i, seq) => matchesWork(rows[i]!, seq, ctx)}
              estimate={i => 26 + (saved('tool:' + rows[i]!.id) ? 110 : 0)} rowKey={i => rows[i]!.id}>
              {i => {
                const block = rows[i]!
                return <RunMember key={block.id} block={block} ctx={ctx} index={i} count={rows.length} live={block.id === liveThinkingId} />
              }}
            </WorkWindow>
          </TreeGroup>
        </div>
      )}
      {tree.lines}
    </div>
  )
})

function Dot() {
  const t = useTheme()
  return <Label color={muted(t, 0.7)} size={13} lineHeight={LINE} style={{ flexShrink: 0, paddingLeft: 5, paddingRight: 5 }}>·</Label>
}

/** A member's place on the run's stem; history (an old row remounted) never animates in. */
const RunMember = memo(function RunMember({ block, ctx, index, count, live }: { block: Block; ctx: RowContext; index: number; count: number; live: boolean }) {
  const fresh = useFresh(block.at)
  const anchor = block.kind === 'runtime_task' ? 16 : MEMBER_ANCHOR
  return (
    <TreeItem joint="node" last={index === count - 1} index={index} count={count} anchor={anchor} tickEnd={block.kind === 'runtime_task' ? 1 - TICK_GAP : undefined} fresh={fresh}>
      {block.kind === 'tool' ? <ToolChipRow block={block} ctx={ctx} /> : block.kind === 'assistant' ? <ThoughtRow block={block} live={live} /> : <WorkRow block={block} ctx={ctx} />}
    </TreeItem>
  )
}, (a, b) => {
  // `count` only moves the elbow off the old last row (`TreeItem` also reads it on leave, which this group never does:
  // it unmounts instead), so a call arriving in the run leaves the earlier rows alone.
  if (a.block !== b.block || a.index !== b.index || (a.index === a.count - 1) !== (b.index === b.count - 1) || a.live !== b.live) return false
  if (a.ctx === b.ctx) return true
  if (a.block.kind !== 'tool' || a.ctx.threadId !== b.ctx.threadId) return false
  // Nested calls consume the full context. A leaf chip only reads its task.
  const id = a.block.call.id
  return !a.ctx.childrenByParent.has(id) && !b.ctx.childrenByParent.has(id)
    && a.ctx.tasksByToolCall.get(id) === b.ctx.tasksByToolCall.get(id)
})

/** The verb of a member: past or present tense, or what failed ("Failed to read"). */
function memberVerb(view: ReturnType<typeof toolView>, target: ToolTarget | null, isError: boolean): string {
  if (!target) return view.label
  if (!isError) return view.activity.verb
  const failed: Partial<Record<string, string>> = { read: 'Failed to read', edit: 'Failed to edit', write: 'Failed to write', command: 'Failed to run', search: 'Failed to search for' }
  return failed[view.activity.kind] ?? view.label
}

/** A tool call in a run: verb, chip, line counts; its output (and nested calls) open below. */
const ToolChipRow = memo(function ToolChipRow({ block, ctx }: { block: ToolBlock; ctx: RowContext }) {
  const t = useTheme()
  const [open, setOpen] = useRowState(`tool:${block.id}`, false)
  const task = ctx.tasksByToolCall.get(block.call.id)
  const active = !!task && isTaskActive(task)
  const view = useMemo(() => toolView(block, active), [block, active])
  const target = useMemo(() => (view.surface || view.item ? null : toolTarget(block.call, view.activity)), [block.call, view])
  const resultImage = view.activity.kind === 'read' && !block.isError && view.screenshots.length === 1 ? view.screenshots[0] : undefined
  const counts = useMemo(() => !block.isError && (view.activity.kind === 'edit' || view.activity.kind === 'write') ? toolLineCounts(block.call, block.output) : null, [block.call, block.output, block.isError, view.activity.kind])
  const children = ctx.childrenByParent.get(block.call.id) ?? []
  const canExpand = children.length > 0 || view.hasOutput
  const outputTarget = useFindTarget(block.seq, 'tool_output')
  const nestedTarget = useFindInside(children)
  useOpenForFind(canExpand ? (outputTarget?.generation ?? nestedTarget) : 0, open, setOpen)
  const inputTarget = useFindTarget(block.seq, 'tool_input')
  const inputMark = useFindMark(inputTarget, inputTarget?.occurrence ?? null)
  const tree = useTreeSlot()
  const running = !block.complete || active
  const tone = block.isError && !block.resultUnknown ? destructive(t, 0.85) : muted(t)
  const toggle = canExpand ? () => setOpen(!open) : undefined
  // A harness's skill tool ("Used skill review"): the verb, then the skill as a chip that opens its page.
  const skill = !target && toolVisualKind(block.call, view.activity) === 'skill' && view.activity.detail ? view.activity.detail : null
  const verb = skill ? view.activity.verb : memberVerb(view, target, block.isError && !block.resultUnknown)
  return (
    <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%', paddingTop: 1, paddingBottom: 1, minWidth: 0 }}>
      <div ref={inputMark.ref} highlight={inputMark.highlight} testId={`tool-row-${block.call.id}`} style={{ display: 'flex', alignItems: 'center', gap: 6, height: MEMBER_LINE, minWidth: 0 }}>
        <div
          role={toggle ? 'button' : undefined}
          tabIndex={toggle ? 0 : undefined}
          aria-expanded={toggle ? open : undefined}
          aria-label={toggle ? (block.resultUnknown ? `${verb}, result unknown` : verb) : undefined}
          onClick={toggle}
          onKeyDown={toggle ? (e) => {
            const k = e.key?.toLowerCase()
            if (k === 'enter' || k === 'space' || e.key === ' ') {
              e.preventDefault?.()
              toggle()
            }
          } : undefined}
          style={{ display: 'flex', flexShrink: target ? 0 : 1, minWidth: 0, cursor: toggle ? 'pointer' : 'default' }}
        >
          {running ? <Shimmer text={verb} color={tone} size={13} lineHeight={MEMBER_LINE} /> : <Label color={tone} size={13} lineHeight={MEMBER_LINE} truncate style={{ hover: { color: block.isError && !block.resultUnknown ? tone : t.text } }}>{verb}</Label>}
        </div>
        {target?.kind === 'files' && <FileChips paths={target.paths} resultImage={resultImage} threadId={ctx.threadId} failed={block.isError && !block.resultUnknown} />}
        {skill && <SkillChip name={skill} threadId={ctx.threadId} failed={block.isError && !block.resultUnknown} />}
        {target?.kind === 'command' && <Chip text={`$ ${target.command}`} mono failed={block.isError && !block.resultUnknown} onClick={toggle} testId={`command-chip-${block.call.id}`} />}
        {target?.kind === 'query' && (
          <>
            <Chip text={target.query} failed={block.isError && !block.resultUnknown} onClick={toggle} testId={`query-chip-${block.call.id}`} />
            {target.scope && <Label color={muted(t, 0.75)} size={12} lineHeight={MEMBER_LINE} truncate style={{ flexShrink: 1 }}>{target.scope === 'the web' ? 'on the web' : `in ${basename(target.scope)}`}</Label>}
          </>
        )}
        {counts && (counts.additions > 0 || counts.deletions > 0) && (
          <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
            {counts.additions > 0 && <Label color={t.v('--color-decoration-added')} size={12} lineHeight={MEMBER_LINE}>{`+${counts.additions}`}</Label>}
            {counts.deletions > 0 && <Label color={t.v('--color-decoration-deleted')} size={12} lineHeight={MEMBER_LINE}>{`−${counts.deletions}`}</Label>}
          </div>
        )}
        {block.resultUnknown && <Label color={muted(t)} size={12} lineHeight={MEMBER_LINE} style={{ flexShrink: 0 }}>Result unknown</Label>}
        {view.surface?.app && !view.label.endsWith(view.surface.app) && <Label color={muted(t, 0.55)} size={11}>{view.surface.app}</Label>}
        <div onClick={toggle} style={{ display: 'flex', alignItems: 'center', alignSelf: 'stretch', flexGrow: 1, minWidth: 8, cursor: toggle ? 'pointer' : 'default' }}>
          {canExpand && <Chevron open={open} size={12} color={muted(t, 0.55)} />}
        </div>
      </div>
      {canExpand && <ToolPanel block={block} ctx={ctx} view={view} open={open} nested={children} />}
      {tree.lines}
    </div>
  )
})

/** Up to two file chips, then "+N". */
function FileChips({ paths, resultImage, threadId, failed }: { paths: string[]; resultImage?: string; threadId: ThreadId; failed: boolean }) {
  const t = useTheme()
  const shown = paths.slice(0, 2)
  return (
    <>
      {shown.map((path) => <FileChip key={path} path={path} resultImage={paths.length === 1 ? resultImage : undefined} threadId={threadId} failed={failed} />)}
      {paths.length > shown.length && <Label color={muted(t, 0.75)} size={12} lineHeight={MEMBER_LINE} style={{ flexShrink: 0 }}>{`+${paths.length - shown.length}`}</Label>}
    </>
  )
}

/** zeron's file badge: a 22 px ink well holding a 20 px icon well (14 px file-type icon) and the file's name. Opens the
 *  file as a tab beside the chat (`openTabFromPane`, like a chat file link), relative to the thread's workspace. */
function FileChip({ path, resultImage, threadId, failed }: { path: string; resultImage?: string; threadId: ThreadId; failed: boolean }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const kind = getFileIconName(path)
  const color = fileIconColors[kind] ?? t.text
  const well = t.variant === 'dark' ? `rgba(0, 0, 0, ${g.on ? 0.32 : 0.16})` : `rgba(255, 255, 255, ${g.on ? 0.32 : 0.16})`
  const [image, setImage] = useState(false)
  const open = async () => {
    // An image opens in the viewer, wherever it is: the daemon serves it from the workspace, from the folder its harness keeps
    // this session's pasted images in, or when a message names it (`ThreadImagePreview`).
    if (isImageFile(path)) { setImage(true); return }
    // A skill's SKILL.md opens as the skill's page.
    const skill = skillNameFromPath(path)
    if (skill) { openSkillPage(pane.id, { name: skill, path }); return }
    try {
      const cwd = pane.get().open.thread?.cwd
      let relative = underWorkspace(path, cwd) ?? await resolveWorkspaceFile(threadClient(threadId), threadId, path) ?? (path.startsWith('/') ? null : path)
      if (!relative) {
        // Outside the workspace: it opens read-only once the daemon (and, on this machine, the user) allows it.
        const outside = await allowOutsideFile(threadClient(threadId), threadId, path)
        if (outside === 'cancelled') return
        relative = outside
      }
      if (!relative) throw new Error(`${basename(path)} is outside this thread's workspace. Ask the agent to copy it into the workspace.`)
      openTabFromPane(pane.id, { kind: 'file', path: relative, root: 'thread' })
    } catch (e) { reportError('Unable to open the file', e) }
  }
  return (
    <>
    <div
      testId={`file-chip-${path}`}
      role="link"
      tabIndex={0}
      aria-label={skillNameFromPath(path) ? `Open the ${skillNameFromPath(path)} skill` : `Open ${fileLabel(path)}`}
      onClick={() => void open()}
      onKeyDown={(e) => {
        const k = e.key?.toLowerCase()
        if (k === 'enter' || k === 'space' || e.key === ' ') {
          e.preventDefault?.()
          void open()
        }
      }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, height: 22, paddingLeft: 1, paddingRight: 6, borderRadius: 5, backgroundColor: failed ? destructive(t, 0.12) : ink(t, 0.06), flexShrink: 1, minWidth: 0, cursor: 'pointer', hover: { backgroundColor: failed ? destructive(t, 0.18) : ink(t, 0.1) } }}
    >
      <div style={{ display: 'flex', width: 20, height: 20, borderRadius: 4, alignItems: 'center', justifyContent: 'center', backgroundColor: well, flexShrink: 0 }}>
        <Icon source={menuFileIcons[kind] ?? menuFileIcons['code-brackets']!} size={14} color={color} />
      </div>
      <Label color={failed ? destructive(t) : fg(t, 0.85)} size={12} lineHeight={18} truncate>{fileLabel(path)}</Label>
    </div>
    {image && <ThreadImagePreview threadId={threadId} source={path} resultImage={resultImage} onClose={() => setImage(false)} />}
    </>
  )
}

/** A skill a harness's skill tool loaded, in a file chip's ink well: it resolves through the thread's skill index and opens
 *  the skill's page; one the thread does not list stays a plain chip, and its tooltip says why. */
function SkillChip({ name, threadId, failed }: { name: string; threadId: ThreadId; failed: boolean }) {
  const t = useTheme()
  const pane = usePaneAccess()
  const target = useMemo(() => ({ name, path: '' }), [name])
  const { state, context } = useResolvedSkill(threadId, target)
  const openable = state.kind === 'found'
  const open = () => { if (state.kind === 'found') openSkillPage(pane.id, state.skill, context?.machineId) }
  return (
    <Tip label={skillChipTip(name, state)}>
      <div testId={`skill-chip-${name}`} role={openable ? 'link' : undefined} tabIndex={0} aria-label={skillChipTip(name, state)}
        onClick={openable ? open : undefined}
        onKeyDown={openable ? (e: { key?: string; preventDefault?: () => void }) => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') { e.preventDefault?.(); open() }
        } : undefined}
        style={{ display: 'flex', alignItems: 'center', gap: 6, height: 22, paddingLeft: 4, paddingRight: 7, borderRadius: 5, backgroundColor: failed ? destructive(t, 0.12) : ink(t, 0.06), flexShrink: 1, minWidth: 0, cursor: openable ? 'pointer' : 'default', hover: { backgroundColor: failed ? destructive(t, 0.18) : openable ? ink(t, 0.1) : ink(t, 0.06) } }}>
        <Icon source={G.skill} size={13} color={t.v('--color-accent-blue')} />
        <Label color={failed ? destructive(t) : fg(t, 0.85)} size={12} lineHeight={18} truncate>{name}</Label>
      </div>
    </Tip>
  )
}

/** A command (`$ bun test`, monospace) or a query in the same ink well as a file chip. */
function Chip({ text, mono = false, failed, onClick, testId }: { text: string; mono?: boolean; failed: boolean; onClick?: () => void; testId: string }) {
  const t = useTheme()
  return (
    <div
      testId={testId}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={onClick ? text : undefined}
      onClick={onClick}
      onKeyDown={onClick ? (e) => {
        const k = e.key?.toLowerCase()
        if (k === 'enter' || k === 'space' || e.key === ' ') {
          e.preventDefault?.()
          onClick()
        }
      } : undefined}
      style={{ display: 'flex', alignItems: 'center', height: 22, paddingLeft: 6, paddingRight: 6, borderRadius: 5, backgroundColor: failed ? destructive(t, 0.12) : ink(t, 0.06), flexShrink: 1, minWidth: 0, cursor: onClick ? 'pointer' : 'default', ...(onClick ? { hover: { backgroundColor: failed ? destructive(t, 0.18) : ink(t, 0.1) } } : {}) }}
    >
      <Label color={failed ? destructive(t) : fg(t, 0.85)} size={12} lineHeight={18} font={mono ? FONT_MONO : undefined} truncate>{text}</Label>
    </div>
  )
}

/** Reasoning inside a run: "Thought" (or "Thinking" while it streams); the text opens below. */
const ThoughtRow = memo(function ThoughtRow({ block, live }: { block: Extract<Block, { kind: 'assistant' }>; live: boolean }) {
  block = usePacedAssistant(block)
  const t = useTheme()
  const [open, setOpen] = useRowState(`thinking:${block.id}`, false)
  const target = useFindTarget(block.seq, 'reasoning')
  useOpenForFind(target?.generation ?? 0, open, setOpen)
  const mark = useFindMark(target, target?.occurrence ?? null)
  const tree = useTreeSlot()
  const toggle = () => setOpen(!open)
  return (
    <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingTop: 1, paddingBottom: 1, minWidth: 0 }}>
      <div
        testId={`thought-${block.id}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={live ? 'Thinking' : 'Thought'}
        onClick={toggle}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); toggle() } }}
        style={{ display: 'flex', alignItems: 'center', gap: 6, height: MEMBER_LINE, cursor: 'pointer' }}
      >
        {live ? <Shimmer text="Thinking" color={muted(t)} size={13} lineHeight={MEMBER_LINE} /> : <Label color={muted(t)} size={13} lineHeight={MEMBER_LINE} style={{ hover: { color: t.text } }}>Thought</Label>}
        <Chevron open={open} size={12} color={muted(t, 0.55)} />
      </div>
      {open && (
        <div ref={mark.ref} highlight={mark.highlight} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingTop: 4, paddingBottom: 4 }}>
          <BoundedMarkdown text={block.thinking} tone="muted" at={block.at} />
        </div>
      )}
      {tree.lines}
    </div>
  )
})
