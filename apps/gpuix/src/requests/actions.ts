// What a row, a digit or a key does to a pending approval. One path for the card's clicks, its own key handler and the
// composer's, so the same choice sends the same RPC however it was made.
import { getPals } from '../pals/store.ts'
import type { ApprovalDecision, ApprovalRequest, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { isUserInput, connectorApproval } from '../../../../packages/koko-client/src/userInput.ts'
import { pickRequestInput } from '../../../../packages/koko-client/src/pickRequest.ts'
import { secretRequestInput } from '../../../../packages/koko-client/src/secretRequest.ts'
import { LOGIN_REQUEST_TOOL, PERMISSION_REQUEST_TOOL, PROMPT_REQUEST_TOOL } from '../../../../packages/koko-client/src/types.ts'
import { briefProposalInput, leadGitCardInput, noteChangesProposalInput, settingsProposalInput } from '../../../../packages/koko-client/src/coordinatorCards.ts'
import { browserConsent } from '../../../../packages/koko-client/src/browserTools.ts'
import { openAgentBrowser } from '../agentBrowser/store.ts'
import { sendToThread } from '../composer/store.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { getNav } from '../nav/store.ts'
import { getPaneIds, getPaneState, getState } from '../state.ts'
import { interrupt, reportError, respondApproval } from '../transcript/store.ts'
import { agentName, approvalCard, forwardsDeclineReason, stepHighlight, type CardModel } from './model.ts'
import { stripFixedDenial } from '../../../../packages/koko-client/src/approvalOutcome.ts'
import { keyboardAnswer } from './Panel.tsx'
import { releaseApprovalSilence, settleApprovalSpoken, silenceApprovalSpoken } from './approvalSpoken.ts'
import { claimCardCancel, claimCardSend, getCardUi, patchCardUi, settleCardCancel, settleCardSend } from './ui.ts'

/** The daemon's summoned cards (sign-in, password prompt, macOS permission): each draws and routes its own rows. */
export const SUMMONED_TOOLS: ReadonlySet<string> = new Set([LOGIN_REQUEST_TOOL, PROMPT_REQUEST_TOOL, PERMISSION_REQUEST_TOOL])

/** Whether the first pending request is a tool approval or consent the card answers with numbered rows (not a form or question). */
export function isRowCard(approval: ApprovalRequest): boolean {
  if (secretRequestInput(approval) || pickRequestInput(approval) || briefProposalInput(approval) || settingsProposalInput(approval) || noteChangesProposalInput(approval) || leadGitCardInput(approval)) return false
  if (SUMMONED_TOOLS.has(approval.tool_name)) return false
  return !isUserInput(approval) || !!connectorApproval(approval)
}

/**
 * The harness of the thread that asked, wherever it is open: not the focused pane's, which in a split can be another thread with
 * another harness (its rows would map a digit to a different choice, and its decline note to the wrong path).
 */
export function threadProvider(threadId: ThreadId): string | undefined {
  for (const id of getPaneIds()) {
    const thread = getPaneState(id).open.thread
    if (thread?.id === threadId) return thread.provider.kind
  }
  return getState().threads.find((thread) => thread.id === threadId)?.provider.kind
    ?? getPals().pals.find(p => p.consultation_thread_ids?.includes(threadId))?.profile.capabilities.model.provider?.kind
}

export function cardFor(approval: ApprovalRequest): CardModel | null {
  return isRowCard(approval) ? approvalCard(approval, threadProvider(approval.thread_id)) : null
}

export const SEND_ERROR = 'Unable to send your choice. Check the connection and pick again.'

async function send(approval: ApprovalRequest, decision: ApprovalDecision, row: number, then?: () => void) {
  // One synchronous claim across panes: a decline note sent from both panes sends once.
  if (!claimCardSend(approval.id, row)) return
  try {
    await respondApproval(approval.id, decision)
    // Landed: the row and spoken phase stay locked if the sole pane returns
    // before the approval goes, then bounded idle cleanup takes both.
    settleCardSend(approval.id)
    settleApprovalSpoken(approval.id)
    then?.()
  } catch {
    // The card's exact error line is the one failure surface, spoken by its announcer. No toast repeats it.
    patchCardUi(approval.id, { sending: null, error: SEND_ERROR })
  }
}

/** Row `index` (zero-based) was picked: a decision sends at once, Decline opens its note field. False when there is no such row. */
export function chooseRow(approval: ApprovalRequest, index: number, keyboard: boolean): boolean {
  const card = cardFor(approval)
  const row = card?.rows[index]
  if (!card || !row) return false
  const ui = getCardUi(approval.id)
  if (ui.sending !== null || ui.sent || ui.cancelling || ui.cancelled) return true
  if (row.action.kind === 'decline') {
    patchCardUi(approval.id, { note: true, highlight: index, error: '' })
    return true
  }
  if (keyboard) keyboardAnswer()
  // Taking over a browser means going to it.
  const takesOver = browserConsent(approval)?.ask === 'hand_over'
  void send(approval, row.action.decision, index, takesOver ? () => openAgentBrowser(approval.thread_id) : undefined)
  return true
}

/** The decline note went in (Return): a deny that carries the note; harnesses that drop it get it as the next message. */
export function sendDecline(approval: ApprovalRequest, threadId: ThreadId, note: string, keyboard: boolean) {
  const card = cardFor(approval)
  const ui = getCardUi(approval.id)
  if (!card || ui.sending !== null || ui.sent || ui.cancelling || ui.cancelled) return
  const reason = note.trim()
  if (keyboard) keyboardAnswer()
  const decision: ApprovalDecision = reason ? { decision: 'deny', reason } : { decision: 'deny' }
  // A harness that reads the deny's `reason` must not also get the note as a message; one that drops it gets only the message.
  const provider = threadProvider(approval.thread_id)
  const forwarded = forwardsDeclineReason(approval, provider)
  // The denied tool result already carries the fixed denial sentence; the follow-up carries only the user's own words.
  const followUp = stripFixedDenial(reason)
  void send(approval, decision, card.rows.length - 1, followUp && !forwarded
    ? () => { sendToThread(threadId, { parts: [{ type: 'text', text: followUp }] }, 'queue').catch((e) => reportError(`Unable to send your note to ${agentName(provider)}. Send it again as a message`, e)) }
    : undefined)
}

/** Cancel the turn. The promise settles when the interrupt does: true when it landed, false after the failure toast. */
export function cancelTurn(threadId: ThreadId, keyboard = true): Promise<boolean> {
  if (keyboard) keyboardAnswer()
  return interrupt(threadId).then(() => true, (e) => { reportError('Unable to cancel the turn. Press Esc to try again', e); return false })
}

/**
 * Cancel from an approval card: claim the shared card state first, so both panes mirror the lock
 * and no choice, decline, or key starts over the interrupt. Undelivered lines silence while it
 * runs. A landed cancel speaks nothing more; a failed one releases the silence and the lock, and
 * the card re-offers its current phase for the retry, never the stale decline prompt.
 */
export async function cancelApprovalTurn(approval: ApprovalRequest, threadId: ThreadId, keyboard = true): Promise<void> {
  if (!claimCardCancel(approval.id)) return
  silenceApprovalSpoken(approval.id)
  const landed = await cancelTurn(threadId, keyboard)
  if (landed) settleApprovalSpoken(approval.id)
  else releaseApprovalSilence(approval.id)
  settleCardCancel(approval.id, landed)
}

export function moveHighlight(approval: ApprovalRequest, dir: 1 | -1): boolean {
  const card = cardFor(approval)
  if (!card) return false
  const ui = getCardUi(approval.id)
  if (ui.sending !== null || ui.sent || ui.cancelling || ui.cancelled || ui.note) return true
  patchCardUi(approval.id, { highlight: stepHighlight(ui.highlight, dir, card.rows.length) })
  return true
}

/** An overlay that owns Esc is open: a kit dialog, sheet, select or combobox, or the command palette. */
const overlayOwnsEscape = () => kitOverlayOpen() || getNav().paletteOpen

/**
 * Digits, ↑ ↓, Return and Esc for a row card (the card's own handler and the empty composer's). False when the key is not for
 * the card: the note field is open, the key comes from a composer of another thread (a task's follow-up composer while the pane
 * shows a different thread), or Esc belongs to an open overlay.
 */
export function handleCardKey(approval: ApprovalRequest, threadId: ThreadId, key: string): boolean {
  if (approval.thread_id !== threadId) return false
  const ui = getCardUi(approval.id)
  // While a cancel runs or has landed the card takes no keys, and Escape must not stop the turn again.
  if (ui.sent || ui.cancelling || ui.cancelled) return /^[1-9]$/.test(key) || key === 'up' || key === 'down' || key === 'enter' || key === 'escape'
  if (ui.note) return false
  if (/^[1-9]$/.test(key)) return chooseRow(approval, Number(key) - 1, true)
  if (key === 'up') return moveHighlight(approval, -1)
  if (key === 'down') return moveHighlight(approval, 1)
  if (key === 'enter') return chooseRow(approval, Math.min(ui.highlight, (cardFor(approval)?.rows.length ?? 1) - 1), true)
  if (key === 'escape') {
    if (overlayOwnsEscape()) return false
    void cancelApprovalTurn(approval, threadId)
    return true
  }
  return false
}
