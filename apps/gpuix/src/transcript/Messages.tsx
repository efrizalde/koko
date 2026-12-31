import { useTreeSlot } from '../tree/Tree.tsx'
import { memo, useMemo, useState, type ReactNode } from 'react'
import type { AgentResultItem, ThreadMessagePart } from '../../../../packages/koko-client/src/types.ts'
import { delegationState, messageSenderName, plainLine, purposeLabel, resultNeedsClamp, resultPreview, terminalReasonLabel } from '../../../../packages/koko-client/src/delegations.ts'
import { liveSend } from '../../../../packages/koko-client/src/messageStates.ts'
import { parseSendInput, parseSendResult } from '../../../../packages/koko-client/src/orchestrationTools.ts'
import { clockTime } from './clock.ts'
import { useApp, usePaneAccess } from '../state.ts'
import { openThread } from '../nav/history.ts'
import { useNav } from '../nav/store.ts'
import { useMessages } from '../requests/messages.ts'
import { Label, LOGO_SVG, ProviderMark, useTheme } from '../ui.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { EDGE_FADE } from '../native/local-build.ts'
import { raisedFill, raisedRim, useGlass } from '../platform/glass.ts'
import { Icon } from '../icons.tsx'
import { T } from './glyphs.ts'
import { Chevron, Para, TEXT, fg, muted } from './kit.tsx'
import { Button } from '../kit/Button.tsx'
import { PanelPresence, PanelEnter, keyboardAnswer } from '../requests/Panel.tsx'
import { clear } from '../notes/kit.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { over } from '../theme.ts'
import { BoundedMarkdown, TextDetail } from './markdown.tsx'
import { useRowState, type ToolBlock } from './store.ts'
import { useFresh } from './motion.tsx'
import { eventHint } from './eventLines.ts'
import { WavyTicket } from './WavyLine.tsx'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'


/** `SENDER_CHIP` (`ThreadMessageRows.tsx`): a 20px pill, mark and name inline. A message from Koko itself has no thread to open. */
function SenderChip({ part, kind }: { part: ThreadMessagePart; kind?: string }) {
  const t = useTheme()
  const palAvatar = useThreadPalAvatar()
  const name = messageSenderName(part), from = part.from_thread_id
  const open = from ? () => openThread(from) : undefined
  return <div testId="inbound-sender" role={open ? 'button' : undefined} aria-label={open ? `Open ${name}` : undefined} tabIndex={open ? 0 : undefined}
    onClick={open} onKeyDown={open ? e => { if (e.key === 'enter' || e.key === 'space') { keyboardAnswer(); open() } } : undefined}
    style={{ display: 'flex', alignItems: 'center', gap: 4, height: 20, minWidth: 0, maxWidth: 288, flexShrink: 1, paddingLeft: 6, paddingRight: 6, borderRadius: 10, backgroundColor: fg(t, 0.06), ...(open ? { cursor: 'pointer', hover: { backgroundColor: fg(t, 0.1) } } : {}) }}>
    {!from ? <svg source={LOGO_SVG} style={{ width: 11, height: 11, flexShrink: 0, color: fg(t, 0.7), pointerEvents: 'none' }} /> : palAvatar(from, 11) ?? (kind ? <ProviderMark kind={kind} size={11} /> : null)}
    <Label color={fg(t, 0.85)} size={12} lineHeight={16} truncate>{name}</Label>
  </div>
}

/** `ClampedMarkdown` (`lineage/detail.tsx`): past eight lines or 720 characters the text stops at 11rem, fades out and offers
 *  "Show more". `fade` is the surface behind it; the state is kept per row so a recycled row keeps its choice. On whole-window
 *  glass there is no opaque surface to fade into: with `edgeFade` the clamp fades out by alpha; without it the text stops between
 *  lines (seven) and "Show more" gets a hairline above it. */
const GLASS_CLAMP_LINES = 7
function ClampedMarkdown({ id, text, fade }: { id: string; text: string; fade: string }) {
  const g = useGlass()
  const clamp = resultNeedsClamp(text)
  const [expanded, setExpanded] = useRowState(`clamp:${id}`, false)
  const shut = clamp && !expanded
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <div testId="clamped-markdown" style={{ display: 'flex', flexDirection: 'column', position: 'relative', minWidth: 0, ...(shut ? { maxHeight: g.on && !EDGE_FADE ? GLASS_CLAMP_LINES * TEXT.lineHeight : 176, overflow: 'hidden' as const } : {}) }} edgeFade={g.on && EDGE_FADE && shut ? { bottom: 49 } : undefined}>
      <BoundedMarkdown text={text} />
      {shut && !g.on && <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 49, pointerEvents: 'none', background: { type: 'linear-gradient', angle: 180, stops: [{ color: clear(fade), position: 0 }, { color: fade, position: 1 }] } }} />}
    </div>
    {clamp && <div style={g.on && !EDGE_FADE && shut ? { display: 'flex', flexDirection: 'column', marginTop: 6, paddingTop: 6, borderTopWidth: 1, borderColor: g.rim } : { display: 'flex', flexDirection: 'column' }}><Button variant="ghost" size="sm" testId="clamp-toggle" onKeyboard={keyboardAnswer} onClick={() => setExpanded(!expanded)} style={{ alignSelf: 'flex-start', marginLeft: -8 }}>{expanded ? 'Show less' : 'Show more'}</Button></div>}
  </div>
}

/** `DetailSection`: an 11px quiet label over its content. */
function DetailSection({ label, children }: { label: string; children: ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}><Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>{label}</Label>{children}</div>
}
const card = (t: ReturnType<typeof useTheme>) => t.v('--color-background-elevated-secondary')
/** A raised card on whole-window glass (tint, hairline rim, top highlight); the desktop's elevated surface otherwise. */
const cardStyle = (t: ReturnType<typeof useTheme>, g: ReturnType<typeof useGlass>) => ({ position: 'relative' as const, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: raisedRim(g, t.borderLight), backgroundColor: raisedFill(g, card(t)) })
function purposeIcon(purpose: string) { return purpose === 'question' ? T.question : purpose === 'warning' ? T.alert : purpose === 'task' ? T.listChecks : purpose === 'reply' ? T.undo : T.chatBubble }
export const InboundMessage = memo(function InboundMessage({ part, at }: { part: ThreadMessagePart; at: string }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const sender = useApp(s => s.threads.find(th => th.id === part.from_thread_id))
  const [quoted] = useState(() => {
    const openBlocks = pane.get().open.blocks
    const block = openBlocks.find(b => b.kind === 'tool' && b.complete && parseSendResult(b.output)?.messageId === part.reply_to)
    return block?.kind === 'tool' ? plainLine(parseSendInput(block.call.input).body, 80) : null
  })
  return <div testId="inbound-message" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12, marginBottom: 12, ...cardStyle(t, g) }}>
    <GlassEdge radius={12} color={g.highlight} />
    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><Icon source={purposeIcon(part.purpose)} size={14} color={muted(t)} /><Label color={t.text} size={12} weight={500}>{purposeLabel(part.purpose)}</Label><Label color={muted(t)} size={12}>from</Label>
      <SenderChip part={part} kind={sender?.provider.kind} />
      <div style={{ flexGrow: 1 }} /><Label color={muted(t)} size={11}>{clockTime(at)}</Label>
    </div>
    {part.reply_to && <Para color={muted(t)} size={12}>{quoted ? `Reply to “${quoted}”` : 'Reply to your question'}</Para>}
    {part.body.trim() && <ClampedMarkdown id={part.message_id} text={part.body} fade={over(card(t), t.v('--app-opaque-content-surface'))} />}
  </div>
})

/** Shared delegation facts; paths and conflicts stay bounded and available. */
export function WorkspaceFacts({ item }: { item: Pick<AgentResultItem, 'workspace' | 'branch' | 'base_commit' | 'head_commit' | 'diffstat' | 'files_touched' | 'conflicts'> }) {
  const t = useTheme()
  const [all, setAll] = useState(false)
  const files = item.files_touched ?? [], conflicts = item.conflicts ?? []
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
    <Para color={muted(t)} size={12}>{item.workspace === 'worktree' ? `Worktree${item.branch ? ` · ${item.branch}` : ''}` : 'Shared workspace'}</Para>
    {item.head_commit && <Para color={muted(t)} size={11} selectable>{`${item.base_commit ? `${item.base_commit.slice(0, 8)} → ` : ''}${item.head_commit.slice(0, 8)}`}</Para>}
    {item.diffstat && <Para color={muted(t)} size={12}>{`${item.diffstat.files} files · +${item.diffstat.additions} −${item.diffstat.deletions}`}</Para>}
    {files.slice(0, 5).map(file => <Para key={file} color={muted(t)} size={11} selectable>{file}</Para>)}
    {files.length > 5 && <div style={{ display: 'flex' }}><Button variant="ghost" size="sm" onClick={() => setAll(true)}>{`Show all ${files.length} files`}</Button></div>}
    {all && <TextDetail text={files.join('\n')} title="Changed files" code onClose={() => setAll(false)} />}
    {conflicts.map((c, i) => <div key={`${c.path}:${i}`} style={{ display: 'flex', gap: 8 }}><Para color={t.red} size={12} selectable style={{ flexGrow: 1 }}>{`Ownership conflict: ${c.path}`}</Para><Button variant="ghost" size="sm" onClick={() => openThread(c.owner_thread_id)}>Open owner</Button></div>)}
  </div>
}
function ResultRow({ item, first = false }: { item: AgentResultItem; first?: boolean }) {
  const t = useTheme(), phase = delegationState(item.status)
  const [expanded, setExpanded] = useRowState(`result:${item.task_id}`, false)
  return <div style={{ display: 'flex', flexDirection: 'column', paddingTop: first ? 0 : 8, paddingBottom: 8, borderTopWidth: first ? 0 : 1, borderColor: t.borderLight }}>
    <div testId={`result-toggle-${item.task_id}`} role="button" tabIndex={0} aria-expanded={expanded} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { keyboardAnswer(); setExpanded(!expanded) } }} onClick={() => setExpanded(!expanded)} style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 32, cursor: 'pointer', borderRadius: 6, hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: t.link } }}>
      <ProviderMark kind={item.provider} size={14} /><Label color={t.text} size={13} weight={500} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{item.title}</Label><SwapOnChange active={phase.word} style={{ flexShrink: 0 }}><Label color={item.status === 'failed' ? t.red : muted(t)} size={12}>{phase.word}</Label></SwapOnChange><Chevron open={expanded} color={muted(t)} />
    </div>
    <Para color={muted(t)} size={11}>{[item.role, item.model, terminalReasonLabel(item.terminal_reason), item.workspace === 'worktree' ? 'Worktree' : 'Shared workspace', item.conflicts?.length ? `${item.conflicts.length} ${item.conflicts.length === 1 ? 'conflict' : 'conflicts'}` : ''].filter(Boolean).join(' · ')}</Para>
    {!expanded && <Para color={muted(t)} size={12} style={{ lineClamp: 2 }}>{resultPreview(item)}</Para>}
    <PanelPresence show={expanded}><PanelEnter><div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 8 }}>
      {(item.result || item.error) && <ClampedMarkdown id={`result:${item.task_id}`} text={item.result || item.error || ''} fade={over(card(t), t.v('--app-opaque-content-surface'))} />}
      <WorkspaceFacts item={item} /><div style={{ display: 'flex' }}><Button size="sm" testId={`result-open-${item.task_id}`} onClick={() => openThread(item.thread_id)}>Open agent</Button></div>
    </div></PanelEnter></PanelPresence>
  </div>
}
/** Child agents finished: a wavy event line that opens into a ticket of their results, open from the start since the
 *  results are what the turn waited for (`WavyLine.tsx`). */
export const DelegatedResults = memo(function DelegatedResults({ items, at }: { items: AgentResultItem[]; at: string }) {
  const t = useTheme()
  const attention = items.filter(i => i.status !== 'completed' || i.conflicts?.length).length
  const [open, setOpen] = useRowState(`delegated-results:${at}`, true)
  const text = [`${items.length} delegated ${items.length === 1 ? 'agent' : 'agents'} finished`, attention > 0 ? `${attention} ${attention === 1 ? 'needs' : 'need'} a look` : ''].filter(Boolean).join(' · ')
  return <WavyTicket testId="delegated-results" ariaLabel={text} fresh={useFresh(at)} hint={eventHint(at)} open={open} onToggle={() => setOpen(!open)}
    icon={<Icon source={T.robot} size={12} color={muted(t)} />} text={text}
    panel={<div style={{ display: 'flex', flexDirection: 'column' }}>{items.map((item, i) => <ResultRow key={item.task_id} item={item} first={i === 0} />)}</div>} />
})

export function SentToRow({ block, threadId }: { block: ToolBlock; threadId: string }) {
  const t = useTheme(), palAvatar = useThreadPalAvatar(), input = useMemo(() => parseSendInput(block.call.input), [block.call.input]), result = useMemo(() => parseSendResult(block.output), [block.output])
  const target = useApp(s => s.threads.find(th => th.id === input.threadId))
  const child = useNav(s => input.threadId ? s.children[input.threadId] : undefined)
  const index = useMessages(threadId), record = result?.messageId ? index.byId[result.messageId] : undefined
  const reply = result?.messageId ? index.byId[index.replies[result.messageId] ?? ''] : undefined
  const live = liveSend(result, record, reply, block.complete, block.isError)
  const [expanded, setExpanded] = useRowState(`sent:${block.id}`, false)
  const title = target?.title || child?.title || 'another thread'
  // The recipient's Pal avatar, else its harness mark; the purpose stays in the label. Until the
  // thread is known the purpose glyph holds the same 14px slot, then swaps without moving the row.
  const harness = target?.provider.kind ?? child?.provider.kind
  const avatar = palAvatar(input.threadId)
  const tree = useTreeSlot()
  return <div testId="sent-to-row" paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4 }}>
    <div testId={`sent-toggle-${block.id}`} role="button" tabIndex={0} aria-expanded={expanded} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { keyboardAnswer(); setExpanded(!expanded) } }} onClick={() => setExpanded(!expanded)} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32, cursor: 'pointer', borderRadius: 6, hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: t.link } }}><SwapOnChange kind="icon" active={avatar ? 'pal' : harness ?? 'unknown'} style={{ width: 14, height: 14, flexShrink: 0 }}>{avatar ?? (harness ? <ProviderMark kind={harness} size={14} /> : <Icon source={purposeIcon(input.purpose)} size={14} color={muted(t)} />)}</SwapOnChange><Label color={muted(t)} truncate style={{ flexGrow: 1 }}>{`${block.complete ? 'Sent to' : 'Sending to'} ${title} · ${purposeLabel(input.purpose)}`}</Label><SwapOnChange active={live.word} style={{ flexShrink: 0 }}><Label color={block.isError || live.state === 'failed' ? t.red : muted(t)} size={12}>{live.word}</Label></SwapOnChange><Chevron open={expanded} color={muted(t)} /></div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 22 }}>
      <Para color={muted(t)} size={12} style={{ lineClamp: 1 }}>{`“${plainLine(input.body, 160)}”`}</Para>
      {live.reply && <Para color={muted(t)} size={12} style={{ lineClamp: 1 }}>{`Reply: “${plainLine(live.reply.body, 160)}”`}</Para>}
      {live.held && <Para color={muted(t)} size={12}>{`Waiting for you to approve it in ${title}.`}</Para>}
      {live.state === 'dismissed' && <Para color={muted(t)} size={12}>{`Dismissed in ${title}. It was not delivered.`}</Para>}
      <PanelPresence show={expanded}><PanelEnter><div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 8 }}><DetailSection label="Message"><ClampedMarkdown id={`sent:${block.id}`} text={input.body} fade={t.v('--app-opaque-content-surface')} /></DetailSection>{live.reply && <DetailSection label="Reply"><ClampedMarkdown id={`sent-reply:${block.id}`} text={live.reply.body} fade={t.v('--app-opaque-content-surface')} /></DetailSection>}{result?.waitTimedOut && !live.reply && <Para color={muted(t)} size={12}>No reply yet. It will arrive here when the thread answers.</Para>}</div></PanelEnter></PanelPresence>
      {(expanded || live.held) && input.threadId && <div style={{ display: 'flex' }}><Button size="sm" onClick={() => openThread(input.threadId)}>Open</Button></div>}
    </div>
    {tree.lines}
  </div>
}
