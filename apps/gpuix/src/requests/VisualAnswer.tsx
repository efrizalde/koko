// Visuals that talk back (ADE-69, V1). An agent publishes a visual with `await_answer`; its tool call waits on a
// `koko_visual_answer` card. The page drafts a value as the reader chooses (`koko.answer.draft`), and Koko draws
// the one submit control: the answer bar under the figure. Typing a message instead answers as `replied`; Skip denies.
// While the figure is out of view, a stub above the composer says what is waiting. Once answered, the bar becomes a
// one-line receipt and the picture is redrawn in the page's answered look (`koko-visual-lock`).
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ApprovalRequest, HtmlVisual, JsonValue, UserMessage, VisualAnswerRecord } from '../../../../packages/koko-client/src/types.ts'
import { ANSWER_COPY, answerAction, answerKind, answerReceipt, answerStubTitle, answerTitle, draftLabel, lateAnswerMessage, visualAnswerInput, type AnswerKind } from '../../../../packages/koko-client/src/visualAnswer.ts'
import { palMentionPart } from '../../../../packages/koko-client/src/userInput.ts'
import { TextField } from '../kit/Field.tsx'
import { getState, selectedApproval, useApp } from '../state.ts'
import { respondApproval } from '../transcript/store.ts'
import { agentName } from './model.ts'
import { Label, useTheme } from '../ui.tsx'
import { useControls } from '../kit/controls.ts'
import { Button } from '../kit/Button.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { glyph, identityGlyph, Icon } from '../icons.tsx'
import { T } from '../transcript/glyphs.ts'
import { useGlass } from '../platform/glass.ts'
import { HOVER_FADE, EASE } from '../motion/kit.tsx'
import { webHost } from '../native/webview.ts'
import { answerBarCopy, answerStubHint } from '../transcript/visualFallback.ts'
import { advanceVisualAnswerLine, claimVisualAnswerLine, claimVisualAnswerPress, clearVisualAnswerPressError, failVisualAnswerPress, finishVisualAnswerPress, offerVisualAnswerLine, releaseVisualAnswerClaim, subscribeVisualAnswerSpoken, visualAnswerPressState, visualAnswerSpokenVersion } from './visualAnswerSpoken.ts'

const GLYPH: Record<AnswerKind, string> = { choice: glyph('dashboard-square-01'), settings: glyph('sliders-horizontal'), answer: glyph('hold-04') }
const REPLY = glyph('arrow-turn-backward'), SKIPPED = identityGlyph('cancel-01'), UP = glyph('arrow-up-02')

// ---- module state: drafts and which figures are on screen (the composer and the stub read them) ----

type Draft = { value: JsonValue; label: string }
const drafts = new Map<string, Draft>()
const interacted = new Set<string>()
const onScreen = new Map<string, boolean>()
const reveals = new Map<string, () => void>()
const listeners = new Set<() => void>()
let version = 0
const changed = () => { version++; for (const l of listeners) l() }
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const useVersion = () => useSyncExternalStore(subscribe, () => version)

export function setAnswerOnScreen(visualId: string, visible: boolean) {
  if ((onScreen.get(visualId) ?? false) === visible) return
  if (visible) onScreen.set(visualId, true); else onScreen.delete(visualId)
  changed()
}
/** The figure registers how to scroll itself into view, for the stub's Show. */
export function registerAnswerReveal(visualId: string, reveal: () => void) { reveals.set(visualId, reveal); return () => { if (reveals.get(visualId) === reveal) reveals.delete(visualId) } }

/** The open thread's waiting visual card, if any. */
export function pendingVisualAnswer(threadId: string, pane = getState()): ApprovalRequest | null {
  const open = pane.open
  if (open.thread?.id !== threadId) return null
  const card = selectedApproval(pane)
  // A Pal can ask while the reader is writing to the main agent. Only a
  // single primary visual owns the composer. Tagged visuals have their own field.
  return card?.thread_id === threadId && visualAnswerInput(card) && open.pendingApprovals.length === 1 && !open.pendingQuestions?.length ? card : null
}
export const isVisualAnswerCard = (approval: ApprovalRequest | null | undefined) => !!visualAnswerInput(approval)

/** A message typed while a visual waits answers it in words (`replied`). Text only: anything else goes as a message. */
export function replyToVisual(approval: ApprovalRequest, message: UserMessage): Promise<void> | null {
  if (!message.parts.every(part => part.type === 'text')) return null
  const reply = message.parts.map(part => part.type === 'text' ? part.text : '').join('').trim()
  if (!reply) return null
  return respondApproval(approval.id, { decision: 'submit', response: { reply } })
}

// ---- the figure's answer state ----

export interface VisualAsk {
  /** Machine, thread, and visual: the spoken claim identity across bar, viewer, and stub mounts. */
  identity: string
  title: string
  /** A card is waiting and nothing is recorded yet. */
  waiting: boolean
  /** The agent stopped waiting (timed out) and the reader has chosen since: send it as a message. */
  late: boolean
  kind: AnswerKind
  agent: string
  draftLabel: string | null
  state: 'idle' | 'sending' | 'skipping' | 'error'
  approval: ApprovalRequest | null
  interacted: () => void
  draft: (value: unknown, label?: string) => void
  submit: () => void
  skip: () => void
}

export function useVisualAnswer(visual: HtmlVisual, record: VisualAnswerRecord | null, identity: string): VisualAsk {
  useVersion()
  const approval = useApp(s => s.open.pendingApprovals.find(a => visualAnswerInput(a)?.visual_id === visual.id) ?? null)
  const provider = useApp(s => s.open.thread?.provider.kind)
  const source = useApp(s => {
    if (!visual.ask) return null
    const card = s.open.blocks.find(b => b.kind === 'approval' && visualAnswerInput(b.approval)?.visual_id === visual.id)
    const lane = card?.kind === 'approval' ? card.approval.thread_id : approval?.thread_id
    if (lane === s.selectedId) return null
    const turn = card?.turnId ?? s.open.blocks.find(b => b.kind === 'visual' && b.id === visual.id)?.turnId
    const pal = s.open.blocks.find(b => b.kind === 'pal_consultation' && b.turnId === turn && (!lane || b.laneThreadId === lane))
    // A partial page may lack the routing card. Never guess among tagged recipients.
    if (!lane && !pal) return null
    return lane && pal?.kind === 'pal_consultation' ? pal : undefined
  })
  const displayThread = useApp(s => s.selectedId)
  const agent = source === undefined ? 'A Pal' : source?.palName ?? agentName(provider)
  const kind = answerKind(visual.ask?.schema ?? null)
  const draft = drafts.get(visual.id) ?? null
  const state = visualAnswerPressState(identity)
  const waiting = !!visual.ask && !!approval && !record
  const late = !!visual.ask && record?.status === 'timed_out' && !!draft
  const send = async () => {
    const current = drafts.get(visual.id)
    if (!current || !claimVisualAnswerPress(identity, 'send')) return
    changed()
    offerVisualAnswerLine(identity, 'busy', kind === 'settings' ? `Applying ${current.label}.` : `Sending ${current.label}.`)
    try {
      if (approval && !record) await respondApproval(approval.id, { decision: 'submit', response: { answer: current.value, label: current.label } })
      else {
        const { sendToThread } = await import('../composer/store.ts')
        if (!displayThread || source === undefined) throw new Error('Reopen the thread to send your answer.')
        const parts: UserMessage['parts'] = [{ type: 'text', text: lateAnswerMessage(visual.title, current.label) }]
        if (source) parts.unshift(palMentionPart({ id: source.palId, name: source.palName }))
        await sendToThread(displayThread, { parts }, 'send')
        drafts.delete(visual.id)
        offerVisualAnswerLine(identity, 'receipt', `Sent ${current.label} as a message in “${visual.title}”.`)
      }
      finishVisualAnswerPress(identity)
    } catch { failVisualAnswerPress(identity); offerVisualAnswerLine(identity, 'error', ANSWER_COPY.sendError) }
    changed()
  }
  return {
    identity, title: visual.title, waiting, late, kind, agent, approval, state,
    draftLabel: draft?.label ?? null,
    interacted: () => { interacted.add(visual.id) },
    draft: (value, label) => {
      // Only a page the reader has touched may draft: a page cannot pick an answer by itself.
      if (!interacted.has(visual.id) || !visual.ask || (record && record.status !== 'timed_out')) return
      if (value === null || value === undefined) {
        if (drafts.delete(visual.id)) offerVisualAnswerLine(identity, 'draft', 'Choice cleared. Choose above, then send it.')
      }
      else {
        const drafted = draftLabel(value as JsonValue, label)
        drafts.set(visual.id, { value: value as JsonValue, label: drafted })
        if (record?.status === 'timed_out') offerVisualAnswerLine(identity, 'late', `${agent} went on without your choice. Send ${drafted} as a message.`)
        else if (!record) offerVisualAnswerLine(identity, 'draft', `${drafted} selected. Press Enter to send it.`)
      }
      clearVisualAnswerPressError(identity)
      changed()
    },
    submit: () => void send(),
    skip: () => {
      if (!approval || !claimVisualAnswerPress(identity, 'skip')) return
      changed()
      offerVisualAnswerLine(identity, 'busy', 'Skipping this visual.')
      void respondApproval(approval.id, { decision: 'deny', reason: 'skipped' })
        .then(() => { finishVisualAnswerPress(identity); changed() })
        .catch(() => { failVisualAnswerPress(identity); offerVisualAnswerLine(identity, 'error', ANSWER_COPY.sendError); changed() })
    },
  }
}


/** The one polite live region for this ask, in whichever mount claims the head line. It mounts empty,
 *  fills after a beat, and holds a delivered line before the next one clears it. */
function VisualAnswerAnnouncer({ identity }: { identity: string }) {
  const claimant = useId()
  useSyncExternalStore(subscribeVisualAnswerSpoken, visualAnswerSpokenVersion)
  const head = claimVisualAnswerLine(identity, claimant)
  const [filled, setFilled] = useState<{ id: number; text: string } | null>(null)
  const delivered = useRef<number | null>(null)
  useEffect(() => {
    if (!head) return
    const fill = setTimeout(() => { delivered.current = head.id; setFilled({ id: head.id, text: head.text }) }, 50)
    const hold = setTimeout(() => advanceVisualAnswerLine(identity, head.id), 650)
    return () => { clearTimeout(fill); clearTimeout(hold) }
  }, [identity, head?.id])
  useEffect(() => () => releaseVisualAnswerClaim(identity, claimant, delivered.current), [identity, claimant])
  return <div testId="visual-answer-announcer" role="status" aria-live="polite" aria-label={filled && head && filled.id === head.id ? filled.text : ''} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

/** Under a waiting figure, in place of the caption: what is asked, the hint, the figure's `tools`, Skip and the one send button. */
export function AnswerBar({ ask, live, tools, onReply }: { ask: VisualAsk; live: boolean; tools?: ReactNode; onReply?: () => void }) {
  const t = useTheme(), c = useControls(), g = useGlass()
  // No embedded page to choose in: the bar says so, offers the composer to answer in words, and Skip. There is no send button.
  const words = !webHost.available
  const inline = useApp(s => !!ask.approval && pendingVisualAnswer(s.selectedId ?? '', s)?.id !== ask.approval.id)
  const [writing, setWriting] = useState(false)
  const copy = answerBarCopy(webHost.available, ask.kind, ask.agent, ask.draftLabel)
  const light = t.variant === 'light'
  const sendingNow = ask.state === 'sending' || ask.state === 'skipping'
  const busyLabel = ask.state === 'skipping' ? 'Skipping…' : ANSWER_COPY.sending
  const ready = !!ask.draftLabel && !sendingNow
  const hint = ask.state === 'error' ? ANSWER_COPY.sendError : ask.late ? `${ask.agent} stopped waiting. Send ${ask.draftLabel} as a message.` : copy.hint
  useEffect(() => {
    if (ask.late && ask.draftLabel) offerVisualAnswerLine(ask.identity, 'late', `${ask.agent} went on without your choice. Send ${ask.draftLabel} as a message.`)
    else if (ask.waiting) offerVisualAnswerLine(ask.identity, 'ask', `${answerTitle(ask.kind, ask.agent)} in “${ask.title}”. ${copy.hint}${words ? '' : ' Skip is available, or reply in your own words.'}`)
  }, [ask.identity, ask.waiting, ask.late, ask.draftLabel])
  if (writing && ask.waiting && ask.approval) {
    return <VisualReply key={ask.approval.id} approval={ask.approval} agent={ask.agent} cancel={() => setWriting(false)} />
  }
  return <div testId="visual-answer-bar" role="group" aria-label={answerTitle(ask.kind, ask.agent)} tabIndex={0}
    onKeyDown={e => { if (e.key === 'enter' && ready) ask.submit() }}
    style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 10, marginTop: live ? 16 : 10, paddingTop: 8, paddingBottom: 8, paddingLeft: 12, paddingRight: 8, borderRadius: 12,
      backgroundColor: g.on && light ? 'rgba(51, 134, 214, 0.13)' : c.acc(g.on ? 0.13 : light ? 0.055 : 0.09),
      boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: c.acc(light ? 0.18 : 0.24), inset: true },
      focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 2 } }}>
    <VisualAnswerAnnouncer identity={ask.identity} />
    <div style={{ display: 'flex', width: 24, height: 24, alignItems: 'center', justifyContent: 'center', borderRadius: 7, flexShrink: 0, backgroundColor: c.acc(light ? 0.12 : 0.2) }}>
      <Icon source={GLYPH[ask.kind]} size={14} color={c.accentFg} />
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={13} lineHeight={18} weight={600} truncate>{ask.late ? `${ask.agent} went on without your choice` : copy.title}</Label>
      <div testId="visual-answer-hint" style={{ display: 'flex', minWidth: 0 }}><Label color={ask.state === 'error' ? t.red : t.textSecondary} size={12} lineHeight={17} truncate={!words} style={words ? { whiteSpace: 'normal', lineClamp: 2 } : undefined}>{hint}</Label></div>
    </div>
    {tools}
    {!sendingNow && !ask.late && <Button size="sm" variant="ghost" testId="visual-answer-skip" style={{ height: 28 }} onClick={ask.skip}>{ANSWER_COPY.skip}</Button>}
    {(words || inline) && ask.waiting && <Button size="sm" variant={words ? 'primary' : 'ghost'} testId="visual-answer-reply" icon={REPLY} style={{ height: 28 }} onClick={inline ? () => setWriting(true) : onReply}>{inline ? 'Reply in words' : copy.replyLabel}</Button>}
    {!words && <div paintTransform={{ initial: false, animate: { opacity: ready || sendingNow ? 1 : 0.45 }, transition: { duration: HOVER_FADE.duration, ease: [...EASE.out] as [number, number, number, number] }, retain: true }} style={{ display: 'flex', flexShrink: 0 }}>
      <div testId="visual-answer-send" role="button" tabIndex={ready ? 0 : -1} aria-disabled={!ready || undefined} aria-label={sendingNow ? busyLabel : answerAction(ask.kind, ask.draftLabel)}
        onClick={ready ? ask.submit : undefined} onKeyDown={e => { if (ready && (e.key === 'enter' || e.key === 'space')) ask.submit() }}
        style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 10, paddingRight: 6, borderRadius: 8, cursor: ready ? 'pointer' : 'default',
          backgroundColor: c.acc(light ? 0.14 : 0.3), ...(ready ? { hover: { backgroundColor: c.acc(light ? 0.2 : 0.38) }, active: { backgroundColor: c.acc(light ? 0.24 : 0.24) } } : {}),
          focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 1 } }}>
        {sendingNow && <div aria-hidden style={{ display: 'flex' }}><Spinner size={12} color={c.accentFg} /></div>}
        <Label color={c.accentFg} size={12} lineHeight={16} weight={600}>{sendingNow ? busyLabel : answerAction(ask.kind, ask.draftLabel)}</Label>
        {!sendingNow && <div style={{ display: 'flex', borderRadius: 4, boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: c.acc(0.5), inset: true } }}><Kbd keys={['↵']} /></div>}
      </div>
    </div>}
  </div>
}

function VisualReply({ approval, agent, cancel }: { approval: ApprovalRequest; agent: string; cancel: () => void }) {
  const t = useTheme()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const send = async () => {
    if (busy || !text.trim()) return
    setBusy(true)
    setFailed(false)
    try {
      await replyToVisual(approval, { parts: [{ type: 'text', text }] })
    } catch {
      setFailed(true)
      setBusy(false)
    }
  }
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8 }}>
    <TextField testId="pal-visual-reply" label={`Reply to ${agent}`} placeholder={`Reply to ${agent}`} value={text} onChange={setText} disabled={busy} onSubmit={() => void send()} />
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
      {failed && <Label color={t.red} size={12}>{ANSWER_COPY.sendError}</Label>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
      <Button size="sm" variant="primary" disabled={busy || !text.trim()} onClick={() => void send()}>{busy ? 'Sending…' : 'Send'}</Button>
    </div>
  </div>
}

/** The one-line record under an answered visual: ✓ You chose …, ↩ You replied instead, × Skipped; the figure's `tools` at the end. */
export function AnswerReceipt({ record, ask, title, tools }: { record: VisualAnswerRecord; ask: VisualAsk; title: string; tools?: ReactNode }) {
  const t = useTheme()
  const light = t.variant === 'light'
  const at = new Date(record.at)
  const time = Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const [mark, color] = record.status === 'answered' ? [T.check, light ? '#1a7f37' : '#7ad48a'] : record.status === 'replied' ? [REPLY, t.textTertiary] : [SKIPPED, t.textTertiary]
  const receipt = answerReceipt(record, ask.kind, ask.agent)
  // A timed out receipt is not final: a late choice can still send as a message, so it speaks as its own line.
  useEffect(() => { offerVisualAnswerLine(ask.identity, record.status === 'timed_out' ? 'timeout' : 'receipt', `${receipt} in “${title}”.`) }, [ask.identity, receipt, title, record.status])
  return <div testId="visual-answer-receipt" data-status={record.status} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 6, height: 24, marginTop: 8, minWidth: 0 }}>
    <VisualAnswerAnnouncer identity={ask.identity} />
    <Icon source={mark} size={14} color={color} />
    <Label color={t.text} size={12} lineHeight={16} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{receipt}</Label>
    <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexShrink: 2, minWidth: 0 }}>{`· ${title}`}</Label>
    {time && <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{`· ${time}`}</Label>}
    {tools && <><div style={{ flexGrow: 1 }} />{tools}</>}
  </div>
}

/** Whether the waiting visual's stub belongs above the composer: only while its figure is out of view. */
export function useVisualAnswerStub(approval: ApprovalRequest | null): boolean {
  useVersion()
  const input = visualAnswerInput(approval)
  return !!input && !onScreen.get(input.visual_id)
}

/** Above the composer while the waiting figure is scrolled away (the StackedPanel slot). */
export function VisualAnswerStub({ approval, count }: { approval: ApprovalRequest; count: number }) {
  const t = useTheme(), c = useControls()
  const input = visualAnswerInput(approval)!
  const provider = useApp(s => s.open.thread?.provider.kind)
  const machine = useApp(s => s.selectedMachineId)
  const kind = answerKind(input.schema ?? null)
  const threadId = useApp(s => s.selectedId)
  const identity = `${machine ?? 'local'}:${threadId ?? approval.thread_id}:${input.visual_id}`
  const inline = useApp(s => pendingVisualAnswer(threadId ?? '', s)?.id !== approval.id)
  const hint = inline ? 'Open the visual to choose or reply in words.' : answerStubHint(webHost.available, ANSWER_COPY.stubHint)
  const pal = useApp(s => s.open.blocks.find(b => b.kind === 'pal_consultation' && b.laneThreadId === approval.thread_id))
  const agent = pal?.kind === 'pal_consultation' ? pal.palName : agentName(provider)
  useEffect(() => {
    offerVisualAnswerLine(identity, 'ask', `${answerTitle(kind, agent)} in “${input.title}”. ${hint}`)
  }, [identity, hint])
  return <div testId="visual-answer-stub" style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 12, paddingBottom: 10, paddingLeft: 14, paddingRight: 10 }}>
    <VisualAnswerAnnouncer identity={identity} />
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
      <div style={{ display: 'flex', width: 24, height: 24, alignItems: 'center', justifyContent: 'center', borderRadius: 7, flexShrink: 0, backgroundColor: c.acc(t.variant === 'light' ? 0.12 : 0.2) }}>
        <Icon source={GLYPH[kind]} size={14} color={c.accentFg} />
      </div>
      <Label color={t.text} size={14} lineHeight={20} weight={600} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{answerStubTitle(kind, agent, input.title)}</Label>
      {count > 1 && <Label color={c.accentFg} size={11.5} lineHeight={14} weight={600}>{`1 of ${count}`}</Label>}
      <Button size="sm" variant="secondary" testId="visual-answer-show" icon={UP} style={{ height: 26 }} onClick={() => reveals.get(input.visual_id)?.()}>{ANSWER_COPY.show}</Button>
    </div>
    <Label color={t.textTertiary} size={12} lineHeight={17} style={{ marginLeft: 34 }}>{hint}</Label>
  </div>
}
