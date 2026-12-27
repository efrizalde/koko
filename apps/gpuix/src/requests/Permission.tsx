// The macOS permission card (`koko_request_permission`): the app being built needs a privacy permission. Row 1 opens the pane in
// System Settings on this Mac and tells the daemon (`requests.act open`), which then watches the grant (progress `waiting`) and
// resolves the card once it is on. Only Decline answers the approval. The well shows the app icon and name as the
// System Settings list does (the daemon reads both from the bundle), with the generic tile only when the icon
// cannot be read.
// Spec: `cards/spec.md` §6.
import { Working } from '../kit/Working.tsx'
import { useEffect, useState } from 'react'
import type { ApprovalRequest, PermissionRequestInput, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { permissionAppName, permissionGrantedTitle, permissionPane, permissionRecoveryLine, permissionStillOffMeta, permissionStillOffTitle, permissionTitle, permissionWaitingLine } from '../../../../packages/koko-client/src/requestCards.ts'
import { Icon, ICONS } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { openSystemSettings, revealInFinder, systemSettingsFailure } from '../settings/external.ts'
import { FONT_MONO } from '../theme.ts'
import { Label } from '../ui.tsx'
import { cancelTurn } from './actions.ts'
import { CancelLink, CardShell, HintText, Hints, Kbd, RequestHeader, StatusRow, useCardTokens, Well } from './Card.tsx'
import { actionFailed, agentFor, ChoiceRows, declineLabel, useChoices, type Choice } from './choices.tsx'
import { paneGlyph } from './glyphs.ts'
import { keyboardAnswer } from './Panel.tsx'
import { actOnRequest, refreshProgress, useRequestProgress } from './progress.ts'
import { PhaseIn } from './summoned.tsx'
import { claimPermissionPress, offerPermissionError, permissionBusyAction, permissionBusyOwner, releasePermissionBusy, releasePermissionSyncBusy, syncPermissionBusy, syncPermissionSpoken, type PermissionAction } from './permissionSpoken.ts'
import { usePermissionSpoken } from './usePermissionSpoken.ts'

const ACTIONS: Record<string, PermissionAction> = {
  check: { key: 'check', busyLabel: 'Checking…', line: 'Checking again.' },
  granted: { key: 'granted', busyLabel: 'Checking…', line: 'Checking whether it is on.' },
  decline: { key: 'decline', busyLabel: 'Sending…', line: 'Sending your answer.' },
  stop: { key: 'stop', busyLabel: 'Stopping…', line: 'Stopping waiting.' },
  finder: { key: 'finder', busyLabel: 'Showing…', line: 'Showing the app in Finder.' },
  reopen: { key: 'reopen', busyLabel: 'Opening…', line: 'Opening System Settings.' },
  cancel: { key: 'cancel', busyLabel: 'Canceling…', line: 'Canceling the turn.' },
}

export function permissionView(phase: string | undefined): 'ask' | 'wait' | 'off' | 'done' {
  if (phase === 'waiting') return 'wait'
  if (phase === 'not_granted') return 'off'
  if (phase === 'done') return 'done'
  return 'ask'
}

/** The app, its bundle id or path, and the exact pane. */
export function AppWell({ input }: { input: PermissionRequestInput }) {
  const k = useCardTokens()
  const id = input.bundle_id ?? input.app_path
  return (
    <Well style={{ paddingTop: 8, paddingBottom: 8 }}>
      <div testId="permission-well" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        {input.app_icon
          ? <img testId="permission-app-icon" src={input.app_icon} objectFit="contain" style={{ width: 28, height: 28, flexShrink: 0 }} />
          : <div style={{ display: 'flex', width: 28, height: 28, alignItems: 'center', justifyContent: 'center', borderRadius: 7, flexShrink: 0, backgroundColor: k.chipBg }}>
              <Icon source={ICONS.window} size={16} color={k.t.textSecondary} />
            </div>}
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Label color={k.t.text} size={13} lineHeight={18} weight={600} truncate>{permissionAppName(input)}</Label>
          {id && <Label color={k.t.textTertiary} size={11} lineHeight={15} font={FONT_MONO} truncate>{id}</Label>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 1, minWidth: 0 }}>
          <Icon source={paneGlyph(input.pane)} size={13} color={k.t.textTertiary} />
          <Label color={k.t.textSecondary} size={12} lineHeight={16} truncate>{input.pane_label}</Label>
        </div>
      </div>
    </Well>
  )
}

/** Seconds of waiting before the card offers the remove-and-re-add recovery. */
export const PERMISSION_STALE_SECONDS = 15

/** True once the card has waited long enough that an on switch should have registered. */
export function usePermissionStale(waiting: boolean): boolean {
  const [stale, setStale] = useState(false)
  useEffect(() => {
    if (!waiting) { setStale(false); return }
    const timer = setTimeout(() => setStale(true), PERMISSION_STALE_SECONDS * 1000)
    return () => clearTimeout(timer)
  }, [waiting])
  return stale
}

/** While waiting, an app that must be added can be shown in Finder again, so it can be dragged into the list. */
export const permissionShowsFinder = (input: Pick<PermissionRequestInput, 'needs_app_added' | 'app_path'>) => input.needs_app_added && !!input.app_path

/** The waiting hint: the drag step while the app still has to be added, the check cadence otherwise. */
export function permissionWaitHint(input: Pick<PermissionRequestInput, 'needs_app_added' | 'app_path' | 'detects'>): string {
  if (permissionShowsFinder(input)) return 'Drag it from Finder into the list, or use +.'
  return input.detects ? 'Koko checks every 2 s and continues on its own.' : 'Turn it on, then choose I’ve granted it.'
}

export function PermissionRequestPanel({ approval, input, count, threadId }: { approval: ApprovalRequest; input: PermissionRequestInput; count: number; threadId: ThreadId }) {
  const k = useCardTokens()
  const progress = useRequestProgress(approval.id)
  const view = permissionView(progress?.phase)
  const agent = agentFor(approval)
  const spoken = usePermissionSpoken(approval.id)
  useEffect(() => { void refreshProgress(approval.thread_id) }, [approval.id, approval.thread_id])

  const openAction: PermissionAction = {
    key: 'open',
    busyLabel: 'Opening…',
    line: input.needs_app_added ? 'Opening System Settings and showing the app in Finder.' : 'Opening System Settings.',
  }
  const guard = (key: string) => {
    const busy = permissionBusyAction(approval.id)
    const owner = permissionBusyOwner(approval.id)
    // A row press syncs its own sending state before it runs. A direct press
    // with the same key is a different press, including granted flipping the
    // phase to still off while its check is still in flight.
    if (busy && !(owner?.kind === 'sync' && busy.key === key)) throw new Error('Wait for the current action to finish.')
  }
  const act = async (action: string) => { await actOnRequest(approval.id, action) }
  const open = async () => {
    guard('open')
    await openSystemSettings(progress?.url || input.url).catch(() => { throw new Error(systemSettingsFailure(input.pane_label, ', then choose Check again')) })
    if (input.needs_app_added && input.app_path) await revealInFinder(input.app_path).catch(() => {})
    await act('open')
  }
  const confirm: Choice = input.detects
    ? { label: 'Check again', testId: 'permission-row-check', run: async () => { guard('check'); await act('check') } }
    : { label: 'I’ve granted it', testId: 'permission-row-granted', run: async () => { guard('granted'); await act('granted') } }
  const choices: Choice[] = [
    { label: input.needs_app_added ? 'Open System Settings and show the app in Finder' : 'Open System Settings', testId: 'permission-row-open', run: open },
    ...(view === 'off' ? [confirm] : []),
    { label: declineLabel(approval), decline: true, testId: 'permission-row-decline' },
  ]
  const runWaiting = async (action: PermissionAction, run: () => Promise<void>) => {
    const owner = claimPermissionPress(approval.id, action)
    if (!owner) return
    try { await run() } catch (e) { offerPermissionError(approval.id, actionFailed(e).replace(/`/g, ''), owner) }
    finally { releasePermissionBusy(approval.id, owner) }
  }
  const stop = async (keyboard: boolean) => {
    const owner = claimPermissionPress(approval.id, ACTIONS.stop)
    if (!owner) return
    if (keyboard) keyboardAnswer()
    try { await act('stop') } catch (e) { offerPermissionError(approval.id, actionFailed(e).replace(/`/g, ''), owner) }
    finally { releasePermissionBusy(approval.id, owner) }
  }
  const cancel = async (keyboard: boolean) => {
    const owner = claimPermissionPress(approval.id, ACTIONS.cancel)
    if (!owner) return
    // Hold the claim until the interrupt settles, so a second Escape cannot
    // interrupt again. Settling releases it, and Escape can retry a failure.
    try { await cancelTurn(threadId, keyboard) } finally { releasePermissionBusy(approval.id, owner) }
  }
  const state = useChoices(approval, threadId, choices, {
    active: view === 'ask' || view === 'off',
    beforeChoose: () => permissionBusyAction(approval.id) === null,
    // Asking: Esc cancels the turn. Waiting: it stops waiting (the tool returns `declined`).
    onEscape: () => { if (view === 'wait') void stop(true); else if (view !== 'done') void cancel(true); return true },
  })
  const stale = usePermissionStale(view === 'wait' && input.detects)
  const chip = { label: 'macOS' }
  const stepBadge = input.step && input.steps && input.steps > 1 ? `Step ${input.step} of ${input.steps}` : undefined
  const badge = stepBadge ?? (count > 1 ? `1 of ${count}` : undefined)
  const tile = <Icon source={paneGlyph(input.pane)} size={14} color={k.t.text} />
  const stateError = (state.ui.error || progress?.error || '').replace(/`/g, '')
  const error = spoken.error || stateError || undefined
  const sendingAction = state.ui.sending === null ? null
    : state.ui.sending === 0 ? openAction
    : view === 'off' && state.ui.sending === 1 ? (input.detects ? ACTIONS.check : ACTIONS.granted)
    : ACTIONS.decline
  const sendingKey = sendingAction?.key ?? null
  useEffect(() => {
    if (sendingAction) syncPermissionBusy(approval.id, sendingAction, sendingAction.key === 'decline')
    else for (const key of ['open', 'check', 'granted', 'decline']) releasePermissionSyncBusy(approval.id, key)
    // The action object is rebuilt each render; its key is the sending identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.id, sendingKey])
  const off = view === 'off'
  const meta = off ? permissionStillOffMeta(input) : `${agent}: “${input.reason}”${input.needs_app_added ? ` ${permissionPane(input.pane).name} lists only apps you add, so add ${permissionAppName(input)} first.` : ''}`
  const choiceLabels = choices.map(choice => String(choice.label)).join('; ')
  const waitChoices = ['Stop waiting', ...(permissionShowsFinder(input) ? ['Show in Finder'] : []), input.detects ? 'Open System Settings' : 'I’ve granted it'].join('; ')
  const phaseText = view === 'done'
    ? `${permissionGrantedTitle(input)}. ${agent} is continuing.`
    : view === 'wait'
      ? `${permissionWaitingLine(input)} ${stale ? permissionRecoveryLine(input) : permissionWaitHint(input)} Choices: ${waitChoices}.`
      : `${stepBadge ? `${stepBadge}. ` : ''}${off ? permissionStillOffTitle(input) : permissionTitle(input)}.${input.reason || off ? ` ${meta}` : ''} Choices: ${choiceLabels}.`
  useEffect(() => { syncPermissionSpoken(approval.id, phaseText, stateError) }, [approval.id, phaseText, stateError])
  const announcer = <div testId="permission-announcer" role="status" aria-live="polite" aria-label={spoken.spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  const rowsState = {
    ...state,
    sendNote: async () => {
      const owner = claimPermissionPress(approval.id, ACTIONS.decline)
      if (!owner) {
        offerPermissionError(approval.id, 'Wait for the current action to finish.')
        return false
      }
      try {
        // Success leaves the sending row shown until the card leaves, so
        // transfer the direct claim to that sending state before releasing
        // the direct owner. Escape stays refused; clearing sending releases.
        const sent = await state.sendNote()
        if (sent) syncPermissionBusy(approval.id, ACTIONS.decline, true)
        return sent
      } finally { releasePermissionBusy(approval.id, owner) }
    },
  }

  if (view === 'done') {
    return (
      <CardShell testId="permission-panel" stealFocus={false}>
        {announcer}
        <RequestHeader glyph={ICONS.window} tone="success" title={permissionGrantedTitle(input)} chip={chip} badge={badge} />
        <PhaseIn phase="done"><StatusRow tone="done" live={false} testId="permission-done" label={`${agent} is continuing.`} /></PhaseIn>
      </CardShell>
    )
  }
  if (view === 'wait') {
    const busy = spoken.busyAction
    return (
      <CardShell testId="permission-panel" onKey={(e) => (e.key === 'escape' ? (void stop(true), true) : false)}>
        {announcer}
        <RequestHeader glyph={ICONS.window} tileMark={tile} title={permissionTitle(input)} chip={chip} badge={badge} error={error} />
        <PhaseIn phase="wait">
          <AppWell input={input} />
          <StatusRow live={false} testId="permission-status" label={permissionWaitingLine(input)} />
          <Hints
            left={<HintText>{stale ? permissionRecoveryLine(input) : permissionWaitHint(input)}</HintText>}
            right={
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <Button variant="ghost" size="sm" testId="permission-stop" disabled={!!busy} swap onKeyboard={keyboardAnswer} onClick={() => void stop(false)}>{busy?.key === 'stop' ? busy.busyLabel : 'Stop waiting'}</Button>
                {permissionShowsFinder(input) && <Button variant="ghost" size="sm" testId="permission-finder" disabled={!!busy} swap onClick={() => void runWaiting(ACTIONS.finder, async () => { await revealInFinder(input.app_path!).catch(() => { throw new Error('Couldn’t show the app in Finder.') }) })}>{busy?.key === 'finder' ? busy.busyLabel : 'Show in Finder'}</Button>}
                {input.detects
                  ? <Button size="sm" testId="permission-reopen" disabled={!!busy} swap onClick={() => void runWaiting(ACTIONS.reopen, async () => { await openSystemSettings(progress?.url || input.url).catch(() => { throw new Error(systemSettingsFailure(input.pane_label, '')) }) })}>{busy?.key === 'reopen' ? busy.busyLabel : 'Open System Settings'}</Button>
                  : <Button size="sm" testId="permission-granted" disabled={!!busy} swap onClick={() => void runWaiting(ACTIONS.granted, () => act('granted'))}>{busy?.key === 'granted' ? busy.busyLabel : 'I’ve granted it'}</Button>}
              </div>
            }
          />
        </PhaseIn>
      </CardShell>
    )
  }
  return (
    <CardShell testId="permission-panel" onKey={(e) => state.onKey(e.key ?? '')}>
      {announcer}
      <RequestHeader glyph={ICONS.window} tileMark={tile} title={off ? permissionStillOffTitle(input) : permissionTitle(input)} chip={chip} badge={badge} meta={input.reason || off ? meta : undefined} error={error} />
      <PhaseIn phase={view}>
        <AppWell input={input} />
        <ChoiceRows approval={approval} title={permissionTitle(input)} choices={choices} state={rowsState} sendingLabel={null} disabled={!!spoken.busyAction && state.ui.sending === null} />
        <Hints
          left={state.ui.sending !== null || spoken.busyAction ? <Working live={false} size={12} lineHeight={16} label={(sendingAction?.busyLabel ?? spoken.busyAction?.busyLabel ?? 'Opening…').replace(/…$/, '')} /> : state.ui.note
            ? <><Kbd keys={['↵']} /><HintText>to send your note</HintText><HintText>·</HintText><Kbd keys={['esc']} /><HintText>to go back</HintText></>
            : <><Kbd keys={['↑', '↓']} /><HintText>to move</HintText><HintText>·</HintText><Kbd keys={['1']} /><HintText>–</HintText><Kbd keys={[String(choices.length)]} /><HintText>or</HintText><Kbd keys={['↵']} /><HintText>to choose</HintText>{input.needs_app_added && <><HintText>·</HintText><HintText>drag it into the list or use +</HintText></>}</>}
          right={state.ui.sending !== null || spoken.busyAction || state.ui.note ? undefined : <CancelLink onClick={() => void cancel(false)} />}
        />
      </PhaseIn>
    </CardShell>
  )
}
