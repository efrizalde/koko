// The password prompt (`koko_askpass`): a command the agent ran asks for a password through Koko's askpass helper (sudo, an SSH
// passphrase, git credentials, or a yes/no on an unknown SSH host key), or browser use needs a password or a code for a page. Always a closed form: the composer input hides, Esc is
// ignored, it is never answered automatically, and it rises in even right after a keyboard answer (`PanelEnter always`). The value
// lives in a ref, is cleared after sending and on unmount, and never reaches React state. Spec: `cards/spec.md` §2.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useId, useRef, useState } from 'react'
import type { ApprovalRequest, PromptRequestInput, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { isWebPassword, lockLine, passwordCopy, passwordMeta, passwordPurpose, passwordWarning, promptCaption, wrongAnswerError } from '../../../../packages/koko-client/src/requestCards.ts'
import { useApp } from '../state.ts'
import { Button } from '../kit/Button.tsx'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { FieldShell } from '../kit/Field.tsx'
import { useEditableFocusNote, useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { FONT_MONO, FONT_UI } from '../theme.ts'
import { usePalForThread } from '../pals/store.ts'
import { respondApproval } from '../transcript/store.ts'
import { Label, ProviderMark } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { CardShell, CodeWell, HintText, Hints, Kbd, KeyValueWell, RequestHeader, useCardTokens } from './Card.tsx'
import { actionFailed, agentFor, ChoiceRows, useChoices, type Choice } from './choices.tsx'
import { threadProvider } from './actions.ts'
import { agentName } from './model.ts'
import { RG } from './glyphs.ts'
import { keyboardAnswer } from './Panel.tsx'
import { patchCardUi, retainCardUi, someoneIsTyping, useCardUi } from './ui.ts'
import {
  clearPromptRequestError,
  settlePromptRequestSpoken,
  offerPromptRequestAsk,
  offerPromptRequestBusy,
  offerPromptRequestError,
  offerPromptRequestNotice,
  type PromptRequestAction,
} from './promptRequestSpoken.ts'
import { usePromptRequestSpoken } from './usePromptRequestSpoken.ts'

/** The provider kind behind the harness's display name in the input ("Claude Code" → `claude-code`), for its mark. */
export function harnessKind(harness: string): string | undefined {
  const name = harness.toLowerCase()
  return name.startsWith('claude') ? 'claude-code' : name.startsWith('codex') ? 'codex' : name.startsWith('opencode') ? 'opencode' : name.startsWith('cursor') ? 'cursor' : name === 'pi' || name.startsWith('pi ') ? 'pi' : name.startsWith('omp') ? 'omp' : undefined
}

/** "Claude" for "Claude Code": the agent's short name for the lock line. */
const harnessAgent = (harness: string): string | undefined => { const kind = harnessKind(harness); return kind ? agentName(kind) : undefined }

export function PromptRequestPanel({ approval, input, count, threadId }: { approval: ApprovalRequest; input: PromptRequestInput; count: number; threadId: ThreadId }) {
  const k = useCardTokens()
  const copy = passwordCopy(input)
  const hostKey = passwordPurpose(input) === 'ssh_host_key'
  const title = useApp((s) => s.threads.find((t) => t.id === approval.thread_id)?.title ?? (s.open.thread?.id === approval.thread_id ? s.open.thread.title : null))
  const provider = harnessKind(input.harness) ?? threadProvider(approval.thread_id)
  const pal = usePalForThread(approval.thread_id)?.profile.name.trim()
  const caption = promptCaption(input)
  const warning = passwordWarning(input)
  const expanded = useCardUi(approval.id).expanded
  useEffect(() => retainCardUi(approval.id), [approval.id])
  const instance = useId()
  const { spoken, busyAction, error, landed } = usePromptRequestSpoken(approval.id)
  const meta = passwordMeta(input, title ?? null, pal)
  const wrong = wrongAnswerError(input)
  // The ask in the card's own words. The command, the prompt text, and
  // the fingerprint stay browsable in their wells and never speak.
  const ask = [
    count > 1 ? `1 of ${count}.` : '',
    /[.!?]$/.test(copy.title) ? copy.title : `${copy.title}.`,
    meta,
    wrong ?? '',
    warning ?? '',
    hostKey
      ? 'Choices: 1 Trust and connect, 2 Don’t connect. Press 1 or 2 to choose. Enter is off for this choice.'
      : [
          copy.label ? `Field: ${copy.label}.` : '',
          copy.hint,
          input.secret ? lockLine(pal || (harnessAgent(input.harness) ?? agentFor(approval)), input) : '',
          `Choices: Cancel, ${copy.send}.`,
        ].filter(Boolean).join(' '),
  ].filter(Boolean).join(' ')
  useEffect(() => { offerPromptRequestAsk(approval.id, ask) }, [approval.id, ask])
  const announcer = <div testId="prompt-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  const header = (
    <RequestHeader
      glyph={RG[copy.glyph]} title={copy.title} badge={count > 1 ? `1 of ${count}` : undefined}
      chip={{ label: input.harness }} chipMark={provider ? <ProviderMark kind={provider} size={12} /> : undefined}
      meta={meta} wrap={isWebPassword(input)}
    />
  )
  const toggleCommand = () => {
    const next = !expanded
    // Shared phase, not pane-local state: a pane mounting during the
    // press and the sole pane returning after leaving see the same well.
    patchCardUi(approval.id, { expanded: next })
    offerPromptRequestNotice(approval.id, `expand:${instance}`, next ? 'Showing all lines.' : 'Showing less.')
  }
  const command = input.command ? <CodeWell command={input.command} expanded={expanded} onToggle={toggleCommand} /> : null
  if (hostKey) return <HostKeyCard approval={approval} input={input} threadId={threadId} header={header} command={command} announcer={announcer} error={error} />
  return (
    <CardShell testId="prompt-panel" stealFocus={false}>
      {announcer}
      {header}
      {command}
      {warning && (
        <div testId="prompt-warning" style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 10, paddingLeft: 2, minWidth: 0 }}>
          <div style={{ display: 'flex', height: 17, alignItems: 'center', flexShrink: 0 }}><Icon source={RG.shield} size={12} color={k.t.warning} /></div>
          <text style={{ color: k.t.warning, fontSize: 12, lineHeight: 17, fontFamily: '.SystemUIFont', minWidth: 0 }}>{warning}</text>
        </div>
      )}
      {caption && (
        <div testId="prompt-caption" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, marginTop: 8, paddingLeft: 2, minWidth: 0 }}>
          <Label color={k.t.textSecondary} size={12} lineHeight={17}>{caption.label}</Label>
          <text style={{ color: k.t.textSecondary, fontFamily: FONT_MONO, fontSize: 11.5, lineHeight: 17, minWidth: 0, userSelect: 'text' }}>{caption.quote}</text>
        </div>
      )}
      <PromptField approval={approval} input={input} pal={pal} busyAction={busyAction} error={error} landed={landed} />
    </CardShell>
  )
}

function PromptField({ approval, input, pal, busyAction, error, landed }: { approval: ApprovalRequest; input: PromptRequestInput; pal?: string | undefined; busyAction: PromptRequestAction | null; error: string; landed: boolean }) {
  const k = useCardTokens()
  const copy = passwordCopy(input)
  const value = useRef('')
  useEffect(() => () => { value.current = '' }, [])
  const [autoFocus] = useState(() => !someoneIsTyping())
  const canReveal = input.secret && (input.purpose === 'ssh_passphrase' || input.purpose === 'git_password' || isWebPassword(input))
  const [revealed, setRevealed] = useState(false)
  const editableFocus = useEditableFocusNote()
  const ownerRef = useKeyboardOwnerRef()
  const [focused, setFocused] = useState(false)
  const [hasValue, setHasValue] = useState(false)
  // A landed answer locks the form on return: field, Show, Cancel, and
  // Send stay disabled and a second press is refused by the tombstone.
  const busy = busyAction !== null || landed
  const instance = useId()
  const wrong = wrongAnswerError(input)
  const { renderer } = useGpuix()
  const promptInput = useRef<PublicInstance | null>(null)
  const editMenu = useEditMenu({ value: () => value.current, disabled: busy, secure: input.secret && !revealed, testId: 'prompt-input', elementId: () => promptInput.current?.id ?? null, focus: () => { if (promptInput.current) renderer?.focusElement?.(promptInput.current.id) } })
  const respond = async (send: boolean) => {
    if (send && !value.current) return
    // The busy offer claims the answer across panes, so a second press
    // cannot answer over this one, and it mirrors the pressed action.
    // The value itself never enters the spoken model.
    const action: PromptRequestAction = send
      ? { kind: 'send', line: `Sending your ${copy.noun}.` }
      : { kind: 'cancel', line: 'Cancelling this prompt.' }
    if (!offerPromptRequestBusy(approval.id, action)) return
    try {
      await respondApproval(approval.id, send ? { decision: 'submit', response: input.secret ? { secret: value.current } : { value: value.current } } : { decision: 'deny' })
      value.current = ''; setHasValue(false)
      settlePromptRequestSpoken(approval.id)
    } catch (e) { offerPromptRequestError(approval.id, `${actionFailed(e).replace(/\.$/, '')}. Check the connection and try again.`) }
  }
  const toggleReveal = () => {
    const next = !revealed
    setRevealed(next)
    offerPromptRequestNotice(approval.id, `reveal:${instance}`, next ? `${copy.noun[0].toUpperCase()}${copy.noun.slice(1)} shown.` : `${copy.noun[0].toUpperCase()}${copy.noun.slice(1)} hidden.`)
  }
  return (
    <>
      {copy.label && <Label color={k.t.textSecondary} size={12} lineHeight={16} weight={500} style={{ marginTop: 12, paddingLeft: 2 }}>{copy.label}</Label>}
      <FieldShell size="lg" focused={focused} style={{ marginTop: copy.label ? 6 : 12, paddingRight: canReveal ? 4 : undefined }} trailing={canReveal
        ? <Button variant="ghost" size="sm" testId="prompt-reveal" disabled={busy} label={revealed ? `Hide ${copy.noun}` : `Show ${copy.noun}`} onClick={toggleReveal}>{revealed ? 'Hide' : 'Show'}</Button>
        : undefined}>
        <div onAuxClick={editMenu.onAuxClick} style={{ position: 'relative', display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0, height: '100%' }}>
          {!hasValue && (
            <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none' }}>
              <Label color={k.t.textPlaceholder} size={14} truncate>{copy.placeholder}</Label>
            </div>
          )}
          <input
            {...{ secure: input.secret && !revealed, spellcheck: false, autocomplete: 'off' }} autoFocus={autoFocus}
            ref={(el) => { ownerRef(el); promptInput.current = el }} testId="prompt-input" aria-label={copy.label ?? copy.placeholder} readOnly={busy}
            onFocus={() => { editableFocus.onFocus(); setFocused(true) }} onBlur={() => { editableFocus.onBlur(); setFocused(false) }}
            onChange={(e) => { value.current = e.value ?? ''; setHasValue(!!value.current); clearPromptRequestError(approval.id) }}
            onSubmit={() => void respond(true)}
            style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, height: '100%', borderWidth: 0, fontFamily: FONT_UI, fontSize: 14, color: k.t.text, backgroundColor: 'rgba(0, 0, 0, 0)' }}
          />
        </div>
      </FieldShell>
      {editMenu.menu}
      {wrong && !hasValue && <text testId="prompt-wrong" style={{ color: k.del, fontSize: 12, lineHeight: 17, fontFamily: '.SystemUIFont', marginTop: 8, paddingLeft: 2, minWidth: 0 }}>{wrong}</text>}
      {input.secret && (
        <div testId="prompt-lock-line" style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 8, paddingLeft: 2, minWidth: 0 }}>
          <div style={{ display: 'flex', height: 17, alignItems: 'center', flexShrink: 0 }}><Icon source={RG.lock} size={12} color={k.t.textTertiary} /></div>
          <text style={{ color: k.t.textTertiary, fontSize: 11.5, lineHeight: 17, fontFamily: '.SystemUIFont', minWidth: 0 }}>{lockLine(pal || (harnessAgent(input.harness) ?? agentFor(approval)), input)}</text>
        </div>
      )}
      <Hints
        error={error}
        left={<HintText>{copy.hint}</HintText>}
        right={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Button variant="ghost" size="sm" testId="prompt-cancel" disabled={busy} onKeyboard={keyboardAnswer} onClick={() => void respond(false)}>{busyAction?.kind === 'cancel' ? 'Cancelling…' : 'Cancel'}</Button>
            <Button variant="primary" size="sm" swap kbd="↵" testId="prompt-send" disabled={busy || !hasValue} onKeyboard={keyboardAnswer} onClick={() => void respond(true)}>{busyAction?.kind === 'send' ? 'Sending…' : copy.send}</Button>
          </div>
        }
      />
    </>
  )
}

/** "Trust this server?": the fingerprint in a well and two rows, none highlighted. Trusting a host takes a digit or a click. */
function HostKeyCard({ approval, input, threadId, header, command, announcer, error }: { approval: ApprovalRequest; input: PromptRequestInput; threadId: ThreadId; header: React.ReactNode; command: React.ReactNode; announcer: React.ReactNode; error: string }) {
  // The rows' shared state claims the press across panes and while no
  // pane shows the card. The answer itself mirrors that claim into the
  // spoken store, not an effect watching the rows: the sole pane leaving
  // mid-send unmounts every effect, and the busy line, the failure, and
  // the landed settle must still land while away. The fingerprint never
  // enters the model.
  const answer = async (confirmed: boolean, label: string) => {
    offerPromptRequestBusy(approval.id, { kind: confirmed ? 'trust' : 'refuse', line: `Sending your choice: ${label}.` })
    try {
      await respondApproval(approval.id, { decision: 'submit', response: { confirmed } })
      settlePromptRequestSpoken(approval.id)
    } catch (e) {
      offerPromptRequestError(approval.id, actionFailed(e))
      throw e
    }
  }
  const choices: Choice[] = [
    { label: 'Trust and connect', testId: 'hostkey-trust', run: () => answer(true, 'Trust and connect') },
    { label: 'Don’t connect', testId: 'hostkey-refuse', run: () => answer(false, 'Don’t connect') },
  ]
  const state = useChoices(approval, threadId, choices, { initial: null, enterInert: true, terminal: true, onEscape: () => true })
  const { sending, highlight } = state.ui
  const previousHighlight = useRef(highlight)
  useEffect(() => {
    const was = previousHighlight.current
    previousHighlight.current = highlight
    if (highlight >= 0 && highlight !== was && sending === null) {
      const choice = choices[highlight]
      if (choice) offerPromptRequestNotice(approval.id, 'highlight', `${choice.label} highlighted.`)
    }
    // choices is rebuilt each render with the same labels.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.id, sending, highlight])
  return (
    <CardShell testId="prompt-panel" onKey={(e) => (/^[1-9]$/.test(e.key ?? '') || e.key === 'enter' ? state.onKey(e.key!) : false)}>
      {announcer}
      {header}
      {command}
      <KeyValueWell testId="hostkey-well" rows={[
        ...(input.host ? [{ key: 'Host', value: input.host, mono: true }] : []),
        ...(input.key_type ? [{ key: 'Key', value: input.key_type, mono: true }] : []),
        ...(input.fingerprint ? [{ key: 'Fingerprint', value: input.fingerprint, mono: true }] : []),
      ]} />
      <ChoiceRows approval={approval} title="Trust this server?" choices={choices} state={state} sendingLive={false} enterHint={false} />
      <Hints
        error={state.ui.error || error}
        left={state.ui.sending !== null ? <HintText>Sending your choice…</HintText> : <><Kbd keys={['1']} /><HintText>or</HintText><Kbd keys={['2']} /><HintText>to choose</HintText><HintText>·</HintText><Kbd keys={['↵']} /><HintText>is off for this choice</HintText></>}
      />
    </CardShell>
  )
}
