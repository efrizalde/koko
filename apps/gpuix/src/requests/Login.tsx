// The sign-in card (`koko_request_login`): the agent asks you to sign a CLI in. Koko runs the login in the daemon and follows it
// through `RequestProgress`: a choice card while it asks, a status line with the device code while it waits, a closed form for CLIs
// that want a pasted code, and a green "Signed in" frame before the daemon resolves it. Only the decline row answers the approval;
// every other button is `requests.act`. Spec: `.koko-artifacts/ade-69-71/cards/spec.md` §1.
//
// On another machine's thread the CLI signs in there: the card follows that machine's progress, names it, and when the page
// returns to a loopback port there (`RequestProgress.callback`) asks this computer's daemon to catch the return and hand it
// over (`requests.login.handoff`). Where it can't (a busy port, an older daemon), the card asks for the address the page ended on.
import { useEffect, useRef, useState } from 'react'
import { REQUESTS_LOGIN_HANDOFF_FEATURE, type ApprovalRequest, type LoginRequestInput, type RequestProgress, type ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { loginCallbackPlaceholder, loginCallbackWhy, loginDoneTitle, loginFailure, loginSignsIn, loginTitle, loginWaitingLine, shortUrl, type LoginWhere } from '../../../../packages/koko-client/src/requestCards.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { osLabels } from '../platform/os.ts'
import { machineNameOf } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { localClient, machineOfThreadId, threadClient } from '../state.ts'
import { machineHub } from '../machines/index.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { openExternal } from '../settings/external.ts'
import { openTerminalTab } from '../tabs/open.ts'
import { FONT_MONO } from '../theme.ts'
import { T } from '../transcript/glyphs.ts'
import { copyText, readClipboardText } from '../transcript/store.ts'
import { Label } from '../ui.tsx'
import { cancelTurn } from './actions.ts'
import { CancelLink, CardShell, HintText, Hints, Kbd, KeyValueWell, RequestHeader, StatusRow, useCardTokens, Well } from './Card.tsx'
import { actionFailed, ChoiceRows, declineLabel, agentFor, useChoices, type Choice } from './choices.tsx'
import { serviceMark } from './glyphs.ts'
import { keyboardAnswer } from './Panel.tsx'
import { actOnRequest, followThreadProgress, useRequestProgress } from './progress.ts'
import { CodeText, PhaseIn, TimeLeft } from './summoned.tsx'
import { someoneIsTyping } from './ui.ts'
import { isPrimaryNotAltGr } from '../platform/keys.ts'

/** Which body the card shows for the daemon's phase. */
export function loginView(phase: string | undefined): 'ask' | 'wait' | 'paste' | 'done' {
  if (phase === 'waiting' || phase === 'verifying') return 'wait'
  if (phase === 'paste_code') return 'paste'
  if (phase === 'done') return 'done'
  return 'ask'
}

/** Where the card's CLI signs in: this computer, or the other machine that runs the thread, by name. */
export function loginWhere(threadId: ThreadId, input: Pick<LoginRequestInput, 'machine_id' | 'machine_name'>): LoginWhere & { machineId?: string } {
  const here = osLabels().thisComputerInline
  // The thread's listed machine, else the daemon's own word for which machine runs the sign-in.
  let local: string | undefined
  try { local = machineHub().localMachineId } catch { local = undefined }
  const own = localClient()?.info
  local ??= own?.machine_id || own?.environment_id
  const machineId = machineOfThreadId(threadId) ?? (local && input.machine_id && input.machine_id !== local ? input.machine_id : undefined)
  if (!machineId) return { here, remote: null }
  return { here, remote: input.machine_name || machineNameOf(machineId) || 'the other machine', machineId }
}

/** Why the page can't come back by itself, or null when it can (this computer's thread, a page without a loopback return). */
export type CallbackFallback = 'unreachable' | 'busy' | null

/**
 * Open the sign-in page in this computer's browser. On another machine's thread whose page returns to a loopback port there,
 * this computer's daemon first catches that return for it; the page then opens from what it answered. Resolves to why the
 * person must paste the address instead, when the catch isn't possible.
 */
export async function openSignInPage(progress: Pick<RequestProgress, 'url' | 'callback' | 'approval_id'>, machineId: string | undefined, open: (url: string) => Promise<unknown> = openExternal): Promise<CallbackFallback> {
  if (!progress.url) return null
  if (!machineId || !progress.callback) { await open(progress.url); return null }
  const own = localClient()
  let theirs: ReturnType<typeof threadClient> = null
  try { theirs = threadClient(null, machineId) } catch { theirs = null } // that machine is offline
  const knows = (client: typeof own) => !!client?.info?.features?.includes(REQUESTS_LOGIN_HANDOFF_FEATURE)
  let fallback: CallbackFallback = 'unreachable'
  if (own && knows(own) && knows(theirs)) {
    try {
      const { url } = await own.call('requests.login.handoff', { machine_id: machineId, approval_id: progress.approval_id })
      await open(url)
      return null
    } catch (e) {
      // The port is taken here, or that machine moved on: the pasted address does the same job.
      if (/in use/i.test(errorMessage(e))) fallback = 'busy'
    }
  }
  await open(progress.url)
  return fallback
}

export function LoginRequestPanel({ approval, input, count, threadId }: { approval: ApprovalRequest; input: LoginRequestInput; count: number; threadId: ThreadId }) {
  const k = useCardTokens()
  const progress = useRequestProgress(approval.id)
  const view = loginView(progress?.phase)
  const agent = agentFor(approval)
  const where = loginWhere(approval.thread_id, input)
  const [actError, setActError] = useState('')
  const [fallback, setFallback] = useState<CallbackFallback>(null)
  // The page opens on this computer only after this client chose the browser (a reconnect or another client never opens it again).
  const wantsPage = useRef(false)
  useEffect(() => followThreadProgress(approval.thread_id), [approval.id, approval.thread_id])
  const openPage = (next: Pick<RequestProgress, 'url' | 'callback' | 'approval_id'>) =>
    void openSignInPage(next, where.machineId).then(setFallback, () => setActError('Unable to open the sign-in page. Use Open page again.'))
  useEffect(() => {
    if (!wantsPage.current || !progress?.url || progress.method === 'terminal' || (view !== 'wait' && view !== 'paste')) return
    wantsPage.current = false
    openPage(progress)
  }, [progress?.url, progress?.method, view])

  const act = async (action: string, value?: string) => {
    setActError('')
    if (action === 'browser' || action === 'retry') { wantsPage.current = true; setFallback(null) }
    try { await actOnRequest(approval.id, action, value, approval.thread_id) } catch (e) { wantsPage.current = false; throw e }
  }
  const failed = progress?.phase === 'failed'
  const failure = failed ? loginFailure(progress, input.service) : null
  const retry = () => void act(progress?.method === 'terminal' ? 'terminal' : 'retry').catch((e) => setActError(actionFailed(e)))
  const title = loginTitle(input, where.remote)
  const choices: Choice[] = [
    ...input.methods.map((method): Choice => method === 'terminal'
      ? { label: 'Sign in from a terminal', testId: 'login-row-terminal', run: () => act('terminal') }
      : { label: 'Sign in with the browser', testId: 'login-row-browser', run: () => act('browser') }),
    { label: declineLabel(approval), decline: true, testId: 'login-row-decline' },
  ]
  const state = useChoices(approval, threadId, choices, {
    active: view === 'ask',
    // Asking: Esc cancels the turn, as on every choice card. Waiting: it stops the sign-in. The paste form ignores it.
    onEscape: () => {
      if (view === 'ask') cancelTurn(threadId)
      else if (view === 'wait') void act('cancel').catch((e) => setActError(actionFailed(e)))
      return true
    },
  })
  const error = actError || state.ui.error
  const mark = <Icon source={serviceMark(input.cli)} size={14} color={k.t.text} />
  const chip = { label: input.cli, mono: true }
  const badge = count > 1 ? `1 of ${count}` : undefined

  if (view === 'done') {
    return (
      <CardShell testId="login-panel" stealFocus={false}>
        <RequestHeader glyph={T.terminal} tone="success" title={loginDoneTitle(input.service, progress?.account) + (where.remote ? ` on ${where.remote}` : '')} chip={chip} badge={badge} />
        <PhaseIn phase="done"><StatusRow tone="done" testId="login-done" label={`${agent} is continuing.`} /></PhaseIn>
      </CardShell>
    )
  }
  const stepError = progress?.problem || progress?.error ? loginFailure(progress, input.service) : null
  const stepLine = stepError ? `${stepError.title}. ${stepError.body}` : ''
  if (view === 'paste') return <LoginPasteForm approval={approval} input={input} title={title} badge={badge} error={error || stepLine} act={act} />
  if (view === 'wait') return <LoginWaiting approvalId={approval.id} threadId={threadId} input={input} title={title} where={where} fallback={fallback} badge={badge} error={error || stepLine} act={act} reopen={() => { if (progress) openPage(progress) }} />
  return (
    <CardShell testId="login-panel" onKey={(e) => state.onKey(e.key ?? '')}>
      <RequestHeader glyph={T.terminal} tileMark={mark} title={title} chip={chip} badge={badge} meta={input.reason || undefined} error={error || undefined} />
      <PhaseIn phase="ask">
        {failure ? (
          <div style={{ display: 'flex', flexDirection: 'column', marginTop: 12 }}>
            <ProblemRow {...problemProps(failure, { retry }, 'login-problem')} />
          </div>
        ) : (
          <KeyValueWell testId="login-well" rows={[
            ...(input.account ? [{ key: 'Account', value: input.account }] : []),
            ...(input.access ? [{ key: 'Access', value: input.access }] : []),
            ...(input.signs_in ? [{ key: 'Signs in', value: loginSignsIn(input, where) }] : []),
          ]} />
        )}
        <ChoiceRows approval={approval} title={title} choices={choices} state={state} />
        <Hints
          left={state.ui.sending !== null ? <HintText>Starting the sign-in…</HintText> : state.ui.note
            ? <><Kbd keys={['↵']} /><HintText>to send your note</HintText><HintText>·</HintText><Kbd keys={['esc']} /><HintText>to go back</HintText></>
            : <><Kbd keys={['↑', '↓']} /><HintText>to move</HintText><HintText>·</HintText><Kbd keys={['1']} /><HintText>–</HintText><Kbd keys={[String(choices.length)]} /><HintText>or</HintText><Kbd keys={['↵']} /><HintText>to choose</HintText></>}
          right={state.ui.sending !== null || state.ui.note ? undefined : <CancelLink onClick={() => cancelTurn(threadId, false)} />}
        />
      </PhaseIn>
    </CardShell>
  )
}

/** The device code in Menlo 20, its dash quieter, with Copy code (→ "Copied" for 1.5 s). */
function DeviceCode({ code, url }: { code: string; url?: string | null }) {
  const k = useCardTokens()
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1500); return () => clearTimeout(timer) }, [copied])
  const copy = () => { void copyText(code).then((ok) => { if (ok) setCopied(true) }) }
  const pieces = code.split(/([-–])/)
  return (
    <Well>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <div testId="login-code" style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          {pieces.map((piece, i) => <Label key={i} color={/^[-–]$/.test(piece) ? k.t.textTertiary : k.t.text} size={20} lineHeight={28} weight={600} font={FONT_MONO} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{piece}</Label>)}
        </div>
        <Button size="sm" testId="login-copy" icon={copied ? T.check : T.copy} swap label={copied ? 'Copied' : 'Copy code'} onClick={copy}>{copied ? 'Copied' : 'Copy code'}</Button>
      </div>
      {url && <div style={{ display: 'flex', marginTop: 4 }}><CodeText text={`Enter this code on the page that just opened, \`${shortUrl(url)}\`.`} /></div>}
    </Well>
  )
}

function LoginWaiting({ approvalId, threadId, input, title, where, fallback, badge, error, act, reopen }: { approvalId: string; threadId: ThreadId; input: LoginRequestInput; title: string; where: LoginWhere; fallback: CallbackFallback; badge?: string; error: string; act: (action: string, value?: string) => Promise<void>; reopen: () => void }) {
  const progress = useRequestProgress(approvalId)
  const pasteAddress = !!fallback && !!progress?.callback && !!where.remote && progress.method !== 'terminal'
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const terminal = progress?.method === 'terminal'
  const cancel = async (keyboard: boolean) => {
    if (busy) return
    if (keyboard) keyboardAnswer()
    setBusy(true); setFailure('')
    try { await act('cancel') } catch (e) { setFailure(actionFailed(e)) } finally { setBusy(false) }
  }
  const openAgain = () => {
    if (terminal && progress?.terminal) openTerminalTab(threadId, { id: progress.terminal.id, title: progress.terminal.title || undefined })
    else if (progress?.url) reopen()
  }
  return (
    <CardShell testId="login-panel" cmdKeys={['c']} onKey={(e) => {
      if (e.key === 'escape') { void cancel(true); return true }
      if (e.key === 'c' && isPrimaryNotAltGr(e.modifiers) && progress?.user_code) { copyText(progress.user_code); return true }
      return false
    }}>
      <RequestHeader glyph={T.terminal} tileMark={<WaitingMark cli={input.cli} />} title={title} chip={{ label: input.cli, mono: true }} badge={badge}
        meta={pasteAddress && progress?.callback && where.remote ? loginCallbackWhy(progress.callback, { ...where, remote: where.remote }, fallback === 'busy') : undefined} error={failure || error || undefined} />
      <PhaseIn phase="wait">
        {!terminal && progress?.user_code && <DeviceCode code={progress.user_code} url={progress.url} />}
        {pasteAddress && progress?.callback && <CallbackAddress port={progress.callback.port} act={act} />}
        <StatusRow testId="login-status" label={progress ? loginWaitingLine(progress) : 'Waiting for you to finish in the browser…'} trailing={progress?.ends_at ? <TimeLeft endsAt={progress.ends_at} /> : undefined} />
        <Hints
          left={<HintText>Koko checks every 2 s and continues on its own.</HintText>}
          right={
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <Button variant="ghost" size="sm" testId="login-cancel" disabled={busy} onKeyboard={keyboardAnswer} onClick={() => void cancel(false)}>Cancel</Button>
              {(terminal ? progress?.terminal : progress?.url) && <Button size="sm" testId="login-reopen" onClick={openAgain}>{terminal ? 'Show terminal' : 'Open page again'}</Button>}
            </div>
          }
        />
      </PhaseIn>
    </CardShell>
  )
}

function WaitingMark({ cli }: { cli: string }) {
  const k = useCardTokens()
  return <Icon source={serviceMark(cli)} size={14} color={k.t.text} />
}

/** Closed form for CLIs that show a code in the browser and wait for it on stdin. Esc is ignored; Cancel stops the sign-in. */
function LoginPasteForm({ approval, input, title, badge, error, act }: { approval: ApprovalRequest; input: LoginRequestInput; title: string; badge?: string; error: string; act: (action: string, value?: string) => Promise<void> }) {
  const k = useCardTokens()
  const [value, setValue] = useState('')
  const [autoFocus] = useState(() => !someoneIsTyping())
  const [busy, setBusy] = useState<'' | 'paste' | 'cancel'>('')
  const [failure, setFailure] = useState('')
  const run = async (action: 'paste' | 'cancel') => {
    if (busy || (action === 'paste' && !value.trim())) return
    setBusy(action); setFailure('')
    try { await act(action, action === 'paste' ? value.trim() : undefined); if (action === 'paste') setValue('') } catch (e) { setFailure(actionFailed(e)) } finally { setBusy('') }
  }
  return (
    <CardShell testId="login-paste-panel" stealFocus={false}>
      <RequestHeader glyph={T.terminal} tileMark={<WaitingMark cli={input.cli} />} title={title} chip={{ label: input.cli, mono: true }} badge={badge} meta={`${input.service} shows a verification code in the browser. Paste it here.`} error={failure || error || undefined} />
      <PhaseIn phase="paste">
        <TextField
          label="Verification code" testId="login-code-input" size="lg" mono value={value} disabled={!!busy} autoFocus={autoFocus} placeholder="Paste the code"
          {...{ spellcheck: false, autocomplete: 'off' }} style={{ fontSize: 13 }} shell={{ marginTop: 12, paddingRight: 4 }}
          onChange={(next) => { setValue(next); setFailure('') }} onSubmit={() => void run('paste')}
          trailing={<Button variant="ghost" size="sm" testId="login-paste-clipboard" label="Paste the code" onClick={() => { void readClipboardText().then((clip) => { const text = clip.trim(); if (text) setValue(text) }) }}>Paste</Button>}
        />
        <Hints
          left={<CodeText text={`The code goes to the \`${input.cli}\` CLI only.`} color={k.t.textTertiary} />}
          right={
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <Button variant="ghost" size="sm" testId="login-paste-cancel" disabled={!!busy} onKeyboard={keyboardAnswer} onClick={() => void run('cancel')}>Cancel</Button>
              <Button variant="primary" size="sm" swap kbd="↵" testId="login-paste-continue" disabled={!!busy || !value.trim()} onKeyboard={keyboardAnswer} onClick={() => void run('paste')}>{busy === 'paste' ? 'Checking…' : 'Continue'}</Button>
            </div>
          }
        />
      </PhaseIn>
    </CardShell>
  )
}

/** "If the page ends on an error, paste its address here": the address goes to the CLI waiting on the other machine. */
export function CallbackAddress({ port, act }: { port: number; act: (action: string, value?: string) => Promise<void> }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const send = async () => {
    const address = value.trim()
    if (busy || !address) return
    setBusy(true); setFailure('')
    try { await act('callback', address); setValue('') } catch (e) { setFailure(actionFailed(e)) } finally { setBusy(false) }
  }
  return (
    <div testId="login-callback" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <div style={{ display: 'flex', marginTop: 12 }}><CodeText text="If the page ends on an error, paste its address here." /></div>
      <TextField
        label="Page address" testId="login-callback-input" size="lg" mono value={value} disabled={busy} placeholder={loginCallbackPlaceholder({ port })}
        {...{ spellcheck: false, autocomplete: 'off' }} style={{ fontSize: 13 }} shell={{ marginTop: 6, paddingRight: 4 }}
        onChange={(next) => { setValue(next); setFailure('') }} onSubmit={() => void send()}
        trailing={value.trim()
          ? <Button variant="primary" size="sm" swap kbd="↵" testId="login-callback-send" disabled={busy} onKeyboard={keyboardAnswer} onClick={() => void send()}>{busy ? 'Sending…' : 'Continue'}</Button>
          : <Button variant="ghost" size="sm" testId="login-callback-clipboard" label="Paste the address" onClick={() => { void readClipboardText().then((clip) => { const text = clip.trim(); if (text) setValue(text) }) }}>Paste</Button>}
      />
      {failure && <HintText>{failure}</HintText>}
    </div>
  )
}
