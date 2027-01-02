import { Working } from './kit/Working.tsx'
import { FooterActivity } from './composer/ActivitySlot.tsx'
import { clipboardAttachments, EMPTY_IMAGE_NOTICE, emptyImageFileNotice, type ClipboardImage } from './composer/clipboard.ts'
import { onComposerImage } from './composer/imageTarget.ts'
import { useMessageColumnWidth } from './transcript/columnWidth.ts'
import { AttachmentTextPreview } from './composer/AttachmentTextPreview.tsx'
import { formatBytes } from '../../../packages/koko-client/src/textPreview.ts'
import { isPdfAttachment, isTextAttachment } from '../../../packages/koko-client/src/mediaTypes.ts'
import { BorrowedPins } from '../../../packages/koko-client/src/borrowedPin.ts'
import { openTab } from './tabs/open.ts'
import { StatusGlyph } from './composer/StatusGlyph.tsx'
import { ComposerShortcuts } from './composer/Shortcuts.tsx'
import { ComposerJoint, EditorTop, EditorBottom } from './composer/ComposerJoint.tsx'
import { COMPOSER_RADIUS, composerFade, useComposerSurface } from './composer/surface.ts'
import { FooterRow } from './composer/footerWidth.tsx'
import { TokenTextarea, type TokenTextareaHandle } from './composer/TokenTextarea.tsx'
import { CHIP_FONT_SIZE, type TokenReference } from './composer/token-text.ts'
import { type InputSelection } from './native/api.ts'
export { useComposerOverlayHeight, useMeasureComposerOverlay } from './composer/height.ts'
import { useMeasureComposerOverlay } from './composer/height.ts'
import { coordinatorOpenParams, openingMessageText } from '../../../packages/koko-client/src/coordinator.ts'
import { createdThreadId, isQueuedCreate, optimisticThread, uuidv7, type NewChatCreate } from '../../../packages/koko-client/src/newChat.ts'
import { newChats, optimisticCreates, useNewChat } from './composer/newChats.ts'
import { machineName } from './composer/outbox.ts'
import { countComposerSend } from './shell/starPromptApp.ts'
import { getNav } from './nav/store.ts'
import { pendingFor, removePending } from './composer/pending.ts'
import { advanceToNextThread, waitForSendSettlement } from './composer/sendAdvance.ts'
import { goPage, openThread } from './nav/history.ts'
import { preselectedProjectId } from './draft/projectPicker.ts'
import { recentAtByProjectId, recordProjectUse, useRecentProjects } from './draft/recentProjects.ts'
import { setComposerDrafts, setNav } from './nav/store.ts'
import { openSessionScope, registerDraftSessionScope } from './nav/sessionSource.ts'
import { N } from './nav/glyphs.ts'
import { A } from './motion/actionGlyphs.ts'
import { activeEnvironment } from './shell/environment.ts'
import { ContextMenu, MenuItem, Tip } from './nav/overlay.tsx'
import { claimEditClick, editRows, type EditAction } from './kit/editMenuModel.ts'
import { load as loadEnvironmentPreference, save as saveEnvironmentPreference } from './shell/persist.ts'
// The composer (`views/Composer.tsx`, `composerPickerStyles.ts`): a 19.2px-radius
// card with the editor on top and a footer of 28px chips (+ menu, permission
// mode, model and effort), then the 32px round send button, which becomes the
// stop control while the thread runs. Queued follow-ups live in the composer tray above
// the card (`requests/ComposerTray.tsx`).
//
// `ThreadComposer` and `DraftComposer` wire it the way `views/Thread.tsx` and
// `views/Draft.tsx` do; the pickers and data live in `src/composer/`.
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { keepsAccount } from '@/lib/accountUi'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { chipInsertionEdit, createComposerMentionReference, extractPalMentions, nextAttachmentLabel, nextPastedLabel, type AttachmentReference } from '../../../packages/koko-client/src/composerTokens.ts'
import { findModel, modelQualifier, selectedVariant, selectorEffort, triggerTraits, variantSelector } from '../../../packages/koko-client/src/models.ts'
import { promptText } from '../../../packages/koko-client/src/prompts.ts'
import {
  FREE_CHAT_PROJECT_ID,
  isFreeChatProject,
  type AccountSummary,
  type AcpAgentSummary,
  type ContentPart,
  type InteractionMode,
  type MachineId,
  type PermissionMode,
  type ProjectId,
  type QueuedMessage,
  type ProviderInstance,
  type ProviderKind,
  type ProviderModel,
  type ProviderStatus,
  type TaskItem,
  type Thread,
  type UserMessage,
  THREAD_ASIDE_FEATURE,
} from '../../../packages/koko-client/src/types.ts'
import { Icon } from './icons.tsx'
import { Spinner } from './kit/Spinner.tsx'
import { upsert as upsertTask } from './tasks/store.ts'
import { localClient, requireThreadClient, ownProjectId, machineOfThreadId, threadClientOrNull, projectClientOrNull, cachedThreadBlocks, type StateThread, getState, refreshLists, setThreadOpen, threadSyncKey, usePaneCompact, focusPane, getFocusedPaneId, usePaneAccess, getPane, selectPaneThread, setPane, set, subscribe, useApp } from './state.ts'
import { withOwnerMachine } from './composer/threadMachine.ts'
import { asListed, replaceListed } from './machines/merged.ts'
import { useCurrentSpaceId } from './spaces/current.ts'
import { FONT_UI } from './theme.ts'
import { ink, Label, REDUCED_MOTION, useTheme } from './ui.tsx'
import { useGlass } from './platform/glass.ts'
import { isPrimaryChord, isPrimaryNotAltGr, shortcutLabel } from './platform/keys.ts'
import { observePrimaryModifier } from './native/primaryModifier.ts'
import { useChatHidden } from './tabs/hidden.ts'
import { addWindowKeyHandler } from './nav/keys.ts'
import { keyboardAnswer } from './requests/Panel.tsx'
import { isUserInput, connectorApproval } from '../../../packages/koko-client/src/userInput.ts'
import { mergeRestoreText } from '../../../packages/koko-client/src/questionDrafts.ts'
import { ANSWER_COPY } from '../../../packages/koko-client/src/visualAnswer.ts'
import { forkDraftRefusal } from '../../../packages/koko-client/src/forkCommand.ts'
import { isVisualAnswerCard, pendingVisualAnswer, replyToVisual } from './requests/VisualAnswer.tsx'
import { registerThreadModelPicker, setThreadComposerFocus } from './composer/focus.ts'
import { getActiveRegion, noteRegionFocus, registerFocusRegion } from './nav/focusRegions.ts'
import { markLaunchEnter } from './draft/store.ts'
import { handleCardKey, isRowCard } from './requests/actions.ts'
import { cardHasFocus, cardKeyHandler, focusCard, setComposerEmpty } from './requests/ui.ts'
import { scheduleHoldId } from './requests/scheduleProposal.ts'
import { isCardHeld, isSensitiveCard, releaseCard, noteKeystroke, openHeldCard } from './requests/typingGuard.ts'
import { createDraftStore, sidebarDraftKeys, type StoredDraft } from './composer/drafts.ts'
import { draftCarryTarget } from '../../../packages/koko-client/src/continueOn.ts'
import { rekeyMessagePinSpoken } from './transcript/messagePinSpoken.ts'
import { queuedEditRef, queuedEditState, type QueuedEditRef } from './composer/queuedEdit.ts'
import {
  draftReferences,
  idleRecall,
  partsToDraft,
  recallDown,
  recallEdited,
  recallHistory,
  recallUp,
  storeReferences,
  type AttachmentSeed,
  type HistoryPrompt,
  type ImageSeed,
  type PromptDraft,
  type RecallState,
  type StoredReferences,
} from './composer/promptDraft.ts'
import { stashes, stashPreview, useStashes, type StashEntry } from './composer/stash.ts'
import { kitOverlayOpen } from './kit/AlertDialog.tsx'
import { navDialogOpen, navMenuOpen } from './nav/overlay.tsx'
import { terminalHasFocus } from './terminal/focus.ts'
import { editorHasFocus } from './dock/editorFocus.ts'
import { editableHasFocus, keyboardOwnerFocused } from './platform/editableFocus.ts'
import { fullscreenLayerOpen } from './shell/fullscreenLayer.ts'
import { clearQuoteSelection, closeMessageMenu, getMessageMenu, getQuoteSelection } from './transcript/quoteSelection.ts'
import { closeFind, getFind } from './find/store.ts'
import { composerEscapeAction } from './composer/escapeStop.ts'
import { composerSingleRow } from './composer/singleRow.ts'
import { chordCaps, chordMatches, commandChord, customChordClaim, isCustomized, useCommandChord } from './nav/keybindings.ts'
import { effortKeyAllowed, effortRange, stepEffort } from './composer/effortStep.ts'
import { requestStopPending, stopPendingActive, STOP_PENDING_TIMEOUT_MS, type StopPending } from '../../../packages/koko-client/src/stopPending.ts'
import { focusedGroup, hostLeaf } from './tabs/open.ts'
import { CHAT } from './tabs/model.ts'
import { clearNativeSelection, readClipboardPaste, writeClipboardText, writeClipboardTextSync } from './platform/os.ts'
import { promptLinkHref, PROMPT_LINK_MAX } from '../../../packages/koko-client/src/promptLinks.ts'
import { restorePastedLinks } from './composer/pasteRich.ts'
import { isStrayPaste, strayAllowed, strayChar } from './composer/strayTyping.ts'
import { useControls } from './kit/controls.ts'
import { IconButton } from './kit/IconButton.tsx'
import { Button } from './kit/Button.tsx'
import { TrayFrame } from './composer/Tray.tsx'
import { AsideStack } from './aside/AsideStack.tsx'
import { askAside, parseAside } from './aside/store.ts'
import { parseSwarmBoardCommand } from '../../../packages/koko-client/src/swarm.ts'
import { openSwarmPanel } from './dock/store.ts'
import { G } from './composer/glyphs.ts'
import { muted, pickerMenuOpen, PickerItem, PickerLabel, PickerMenu } from './composer/Menu.tsx'
import { effectiveSteer, RunningControls } from './composer/DeliveryPicker.tsx'
import { clipboardSources, sendTargets } from '../../../packages/koko-client/src/machineUtilities.ts'
import { glyphOfMachine, machineHub, useMachines } from './machines/index.ts'
import { readClipboardFrom, sendClipboardTo } from './machines/clipboard.ts'
import { MachineBadge } from './sidebar/MachineBadge.tsx'
import { ThreadMachine } from './machines/ThreadMachine.tsx'
import { useCompletion, type AttachmentView } from './composer/Completion.tsx'
import { insertedRange, newHeldSecrets, relocateHeldSecrets, scanInsertedSecrets } from './composer/secretCatcher.ts'
import { beginHeldSecretStore, relocateHeldSecretQueue, secretStoreRegistry, secretStoreWorkspaceKey, settleHeldSecretStore, type HeldSecret } from './composer/secretQueue.ts'
import { threadLinksInText } from '../../../packages/koko-client/src/threadReferences.ts'
import { registerComposerDrop, unregisterComposerDrop, useComposerDropHover } from './composer/threadDrop.ts'
import { collectThreadSnapshotMarkdown, SnapshotHistoryError, SNAPSHOT_PAGE_ROWS, threadSnapshotMarkdown, threadSnapshotName } from './composer/threadSnapshot.ts'
import { activePalConsultations, seedFromGet, type Block } from '../../../packages/koko-client/src/transcript.ts'
import { isSummonedCard } from './shell/waitingLine.ts'
import { SecretDetected, SecretNameForm, type SecretWorkspace, type StoredSecret } from './composer/SecretCatch.tsx'
import { uploadMediaType } from '../../../packages/koko-client/src/mediaTypes.ts'
import { budgetLabel, budgetUsage, checkBudget } from '../../../packages/koko-client/src/attachmentBudget.ts'
import { pastedTextName, restorePastedText, scanLargePaste, withPasteToken, type LargePaste, type PasteTokenEdit } from './composer/largePaste.ts'
import { PasteNotice, PasteNoticeAnnouncer } from './composer/PasteNotice.tsx'
import { offerPasteSpoken, pasteKeepSpoken, pasteSpokenIdentity, pasteUploadSettledSpoken, rekeyPasteSpoken } from './composer/pasteNoticeSpoken.ts'
import { BranchNotice } from './composer/BranchNotice.tsx'
import { SnoozeStrip } from './composer/SnoozeStrip.tsx'
import { secretMentionPart, type MentionPart } from '../../../packages/koko-client/src/userInput.ts'
import { PanelEnter, PanelPresence } from './requests/Panel.tsx'
import { useThreadCommands } from './composer/commands.ts'
import { accountLead, ModelPicker, ModelTriggerLabel } from './composer/ModelPicker.tsx'
import { normalizeCompare, resolveCompareRun, retargetCompare, soleCompareRoute, toggleCompare, unavailableCompareKind, type CompareSelection } from './composer/compare.ts'
import { PermissionPicker } from './composer/PermissionPicker.tsx'
import { InteractionPicker } from './composer/InteractionPicker.tsx'
import { runModeChange } from './composer/modeChange.ts'
import { onlyFullAccess } from '../../../packages/koko-client/src/permissionModes.ts'
import { hasExplicitPalModel } from './pals/PalModelControl.tsx'
import { usePalForThread } from './pals/store.ts'
import { MachinePicker } from './composer/MachinePicker.tsx'
import { chooseMachine, useMachineLists, useMachineTarget } from './composer/machineTarget.ts'
import { threadCatalogKey, uncataloguedName } from './composer/modelName.ts'
import { useAcpIcons } from './settings/acpIcons.ts'
import { draftModelKey, draftProvider, draftSendAccount } from './composer/draftAccount.ts'
import { infoOf, primaryId } from './accounts/store.ts'
import { groupPathsKey } from './composer/groupPaths.ts'
import { Leave, Pop, SwapOnChange, useLeavingList } from './composer/motion.tsx'
import { DURATION, EASE, Rise } from './motion/kit.tsx'
import { useNativeWindowSize } from './native/layout-hooks.ts'
import { Presence } from './motion/Presence.tsx'
import { DropHighlight } from './motion/DropHighlight.tsx'
import { ImageViewer, type MorphSource } from './motion/ImageMorph.tsx'
import { PATCHED_NATIVE, chordKeys } from './native/local-build.ts'
import { subscribePending, usePendingSends } from './composer/pending.ts'
import { observeElementBounds, type LayoutRect } from './native/layout.ts'
import type { PaintTransformProps } from '@gpuix/native/host'

import { useIconMotion, type IconMotion } from './motion/iconMotion.ts'
import { hoverPressTransform } from './motion/press.ts'
import { describe, machineNameOf, problemLine } from './problems/describe.ts'
import { toastProblem } from './problems/toast.ts'
import { toast } from './shell/toasts.tsx'
import { undoToast } from './nav/undo.ts'
import {
  launchNewChat,
  ensureLoaded,
  assetBytes,
  assetExists,
  pinBorrowedAssets,
  onComposerEditQueued,
  onComposerEditFromHere,
  type EditFromHereDraft,
  onComposerRestore,
  onComposerDraftTake,
  onComposerRestoreAnswers,
  onComposerInsertChip,
  onComposerInsertQuote,
  onComposerSendRequest,
  onComposerAttachFile,
  rememberSentDraft,
  getData,
  interruptThread,
  createOnMachine,
  draftBranchParams,
  loadCatalog,
  loadMachineLists,
  loadPickerRefusals,
  loadProviders,
  loadQueue,
  loadTarget,
  patch,
  patchDraft,
  removeQueued,
  holdQueuedEdit,
  releaseQueuedEditHold,
  sendToThread,
  setQueuedEditing,
  steerQueued,
  stopPalConsultations,
  supportsPalJoin,
  setThreadInteractionMode,
  setThreadMode,
  updateQueued,
  setThreadModel,
  uploadPath,
  uploadBytes,
  uploadAgain,
  useComposer,
} from './composer/store.ts'
import { tokenText } from './composer/token-text.ts'
import { AttachmentStrip } from './composer/AttachmentStrip.tsx'
import { inPromptOrder, alreadyAttachedText, attachmentView, contentHash, newFiles, attachmentInsertion, fileKey, removalEdit, withoutAttachment } from './composer/attached.ts'
import { folderReferenceAllowed, partitionDropPaths, remoteFolderExplanation } from './composer/folderDrop.ts'
import { statSync } from 'node:fs'
import { MAX_QUOTES, mergeQuote, quoteFitsDraft, quoteParts, type Quote } from './composer/quotes.ts'
import { QuoteChips } from './composer/QuoteChips.tsx'
import { isGroupProject } from '../../../packages/koko-client/src/groups.ts'
import { pendingNextTurn } from '../../../packages/koko-client/src/harnessSwitch.ts'
import { ArmedSwitch } from './composer/ArmedSwitch.tsx'
import { pendingPermissionMode } from './requests/Activity.tsx'
import { canSteer } from '../../../packages/koko-client/src/steering.ts'
import { choiceFor, groupCreateParams, mappedGroupChoice } from './groups/tray.ts'
import { rootsChoiceFor, rootsCreateParams, supportsProjectRoots } from '../../../packages/koko-client/src/projectRoots.ts'
import { selectableProviders } from '../../../packages/koko-client/src/unifiedProviders.ts'

export { COMPOSER_RADIUS }
const DEFAULT_PLACEHOLDER = 'Type / for commands'

function StashRows({ children }: { children: () => ReactNode }) {
  return <>{children()}</>
}

export function Composer({ thread, tray, placeholderEnter }: { thread: Thread | null; tray?: ReactNode; placeholderEnter?: PaintTransformProps }) {
  const status = useApp((s) => s.status)
  useEffect(() => {
    if (status === 'open') ensureLoaded()
  }, [status])
  // The open transcript folds `thread_updated` events, so its copy carries the
  // live status; the thread list only refreshes on `projects`/list changes.
  const live = useApp((s) => (!thread ? null : s.open.thread?.id === thread.id ? s.open.thread : s.threads.find((th) => th.id === thread.id) ?? thread))
  // The open copy comes from the owning daemon and names no machine, so scope
  // it first: the composer must read that machine's agents and accounts, not
  // the local machine's.
  const pane = usePaneAccess()
  const owner = useApp(s => s.selectedId === live?.id ? getPane(pane.id)?.machineId : undefined)
  const scoped = useMemo(() => (live ? withOwnerMachine(live, owner ?? machineOfThreadId(live.id)) : null), [live, owner])
  return scoped ? <ThreadComposer key={threadSyncKey(scoped.id, owner)} thread={scoped} placeholderEnter={placeholderEnter} /> : <DraftComposer tray={tray} />
}

// ---- wiring: an open thread ----

const EMPTY_BLOCKS: Block[] = []

function ThreadComposer({ thread, placeholderEnter }: { thread: StateThread; placeholderEnter?: PaintTransformProps }) {
  const advanceChord = useCommandChord('steer-or-send-and-advance')
  const pane = usePaneAccess()
  const threadId = thread.id
  const pal = usePalForThread(threadId)
  const palNeedsModel = !!pal && !hasExplicitPalModel(pal.profile.capabilities.model)
  const hosted = hostLeaf(pane.id) !== pane.id
  // A send the daemon has not answered yet already counts as the running turn: the next Enter queues behind it.
  // An accepted send counts too: its turn is still connecting and the thread
  // update may lag, so a follow-up queues in order instead of briefly
  // rendering as sent ahead of the message already waiting.
  // Tagged Pal-mention sends never start the primary agent, so they do not mark the thread as starting.
  const starting = usePendingSends(threadId).some((p) => p.delivery === 'send' && (p.state === 'sending' || p.state === 'waiting_update' || p.state === 'accepted') && (!pal ? extractPalMentions(p.message.parts).length === 0 : true))
  const running = thread.status === 'running' || thread.status === 'awaiting-approval' || starting
  const openBlocks = useApp((s) => (s.open.thread?.id === threadId ? s.open.blocks : EMPTY_BLOCKS))
  const palConsultationsRunning = useMemo(() => !pal && activePalConsultations(openBlocks).length > 0, [pal, openBlocks])
  const target = useComposer((d) => (d.target?.threadId === threadId ? d.target.state : null))
  // The agents and accounts of the machine that owns the thread (the machine you are at, unless the thread is another's).
  const { providers, accounts, acpAgents } = useMachineLists(thread.machineId)
  // A new chat still waiting in the outbox has no thread to send into yet.
  const waitingChatState = useNewChat(threadId)
  const waitingChat = waitingChatState?.state === 'waiting'
  const catalog = useComposer((d) => d.catalog)
  const catalogLoading = useComposer((d) => d.catalogLoading)
  const catalogEpoch = useComposer((d) => d.catalogEpoch)
  const approval = useApp((s) => (s.open.thread?.id === threadId ? s.open.pendingApprovals[0] : null))
  const projectName = useApp(s => s.projects.find(p => p.id === thread.coordinator_project_id)?.name)

  useEffect(() => {
    if (!pane.frozen) void loadTarget(threadId, thread.machineId)
  }, [threadId, thread.machineId, thread.status, thread.provider.instance, thread.model, pane.frozen])

  const { provider, model, effort } = target?.target ?? thread
  const catalogKey = threadCatalogKey(threadId, provider)
  useEffect(() => {
    if (!pane.frozen) void loadCatalog(threadId, provider, ownProjectId(thread), false, thread.machineId).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogKey, thread.project_id, pane.frozen, catalogEpoch])
  const composerProviders = useMemo(
    () => selectableProviders(providers, provider.kind).map((status) => (status.kind === provider.kind && catalog?.key === catalogKey ? catalog.status : status)),
    [providers, provider.kind, catalog, catalogKey],
  )
  const targetChanged = !!target && (target.target.provider.kind !== thread.provider.kind || target.target.provider.instance !== thread.provider.instance)
  const mode = targetChanged ? target?.pending_permission_mode ?? thread.permission_mode : thread.permission_mode
  const coordinator = !!thread.coordinator_project_id
  // Picking another model, account or harness arms it for the next send
  // (#496, #218); the row above the composer names current and next, and
  // Cancel picks what the thread runs back.
  const armed = pendingNextTurn(thread, target)
  const handoffSelected =
    !!target && (targetChanged || (target.target.model ?? null) !== (thread.model ?? null) || (target.target.effort ?? null) !== (thread.effort ?? null))
  const chooseTarget = async (next: ProviderInstance, model?: string, effort?: string, inherit = !target?.account_override) => {
    const state = await requireThreadClient(threadId, thread.machineId).call('threads.target.set', { thread_id: threadId, target: { provider: next, model, effort }, inherit_account: inherit })
    patch({ target: { threadId, state } })
  }

  // Side questions (`/btw`) need `threads.aside` on the thread's machine; a subagent's composer has its own.
  const canAside = !thread.subagent && !!threadClientOrNull(threadId, thread.machineId)?.info?.features?.includes(THREAD_ASIDE_FEATURE)
  const askThread = useCallback(
    (question: string) => requireThreadClient(threadId, thread.machineId).call('threads.aside', { thread_id: threadId, question }),
    [threadId, thread.machineId],
  )

  const switchHarness = async (next: ProviderInstance, model?: string, effort?: string) => {
    if (running) throw new Error("Finish or stop the Coordinator's current turn before changing its harness.")
    const available = providers.find(p => p.kind === next.kind && p.available)
    if (!available) throw new Error('Choose an available harness for the Coordinator.')
    const modes = available.supported_permission_modes
    const permission = modes.includes(thread.permission_mode) ? thread.permission_mode : modes.includes('supervised') ? 'supervised' : modes[0]
    if (!permission) throw new Error('This harness does not expose a supported permission mode.')
    const owner = activeEnvironment()
    const switched = await requireThreadClient(threadId, thread.machineId).call('coordinator.switch_harness', { project_id: thread.coordinator_project_id!, provider: next, model, effort, permission_mode: permission })
    if (owner !== activeEnvironment()) return
    const state = pane.get()
    // The answer names no machine or merged project: list it in listed form,
    // replacing only this machine's row, never a same-id row of another.
    const listed = state.threads.find(t => t.id === switched.id && t.machineId === thread.machineId) ?? thread
    const row = asListed(listed, switched)
    set({ threads: replaceListed(state.threads, listed, switched) })
    if (state.open.thread?.id === switched.id) setThreadOpen(switched.id, { ...state.open, thread: row })
    await loadTarget(switched.id)
  }

  return (
    <ComposerView
      draftKey={`thread:${threadId}`}
      chatOnly={!!pal}
      readOnly={palNeedsModel}
      focusRef={(focus) => setThreadComposerFocus(pane.id, focus)}
      projectId={isFreeChatProject(thread.project_id) ? undefined : thread.project_id}
      workspaceMachineId={thread.machineId}
      currentThreadId={threadId}
      thread={thread}
      placeholder={
        palNeedsModel
          ? `Select a model above to wake ${pal?.profile.name || 'your Pal'} up…`
          : approval
            ? isVisualAnswerCard(approval) ? ANSWER_COPY.placeholder
            : isUserInput(approval) && !connectorApproval(approval) ? 'Answer the questions above'
            : isSummonedCard(approval) ? 'Choose above to continue'
            : pal && supportsPalJoin(threadId) ? `Message ${pal.profile.name || 'your Pal'}…`
            : 'Resolve this approval request to continue'
            : running && !(pal && supportsPalJoin(threadId))
              ? 'Ask for follow-up changes'
              : pal
                ? `Message ${pal.profile.name || 'your Pal'}…`
                : coordinator
                  ? `What should we work on in ${projectName ?? 'this project'}?`
                  : undefined
      }
      running={running}
      starting={starting && thread.status !== 'running' && thread.status !== 'awaiting-approval'}
      palConsultationsRunning={palConsultationsRunning}
      onStop={() => (running ? interruptThread(threadId) : stopPalConsultations(threadId))}
      onSend={(message, delivery) => {
        // A message typed while a visual waits for an answer answers it in words.
        const waiting = pendingVisualAnswer(threadId)
        return (waiting && replyToVisual(waiting, message)) || sendToThread(threadId, message, delivery)
      }}
      onAside={canAside ? (question) => void askAside(threadId, question, askThread) : undefined}
      advanceHint={running || hosted || !advanceChord ? undefined : `Send & next ${chordCaps(advanceChord).join('')}`}
      onAdvance={hosted ? undefined : async (sendId) => {
        // Advance only after the send is accepted locally: a failed bubble keeps the reader here (#256).
        if (typeof sendId === 'string' && (await waitForSendSettlement(threadId, sendId)) === 'failed') return
        // The reader may have moved on while the send settled; never yank them back.
        if (getFocusedPaneId() !== pane.id || pane.get().selectedId !== threadId) return
        advanceToNextThread(threadId)
      }}
      sendDisabled={waitingChat}
      sendDisabledReason={waitingChat ? waitingChatState?.held ? `Waiting for ${machineName(thread.machineId)} · keep Koko open to send its attachments. You can send again once it has the chat.` : `Waiting for ${machineName(thread.machineId)}. You can send again once it has the chat.` : undefined}
      canSteer={handoffSelected || canSteer(thread.provider)}
      mode={mode}
      allowModeReselect={!!pendingPermissionMode(thread, target) && !targetChanged}
      onModeChange={(m) => runModeChange(() => setThreadMode(threadId, m, thread.machineId), (e, retry) => toastProblem(e, { action: 'change the permission mode', retry }))}
      interactionMode={thread.interaction_mode ?? 'default'}
      onInteractionModeChange={(m) => runModeChange(() => setThreadInteractionMode(threadId, m, thread.machineId), (e, retry) => toastProblem(e, { action: 'change the interaction mode', retry }))}
      provider={provider}
      providers={composerProviders}
      accounts={accounts}
      acpAgents={acpAgents}
      accountFollowsDefaults={target ? !target.account_override : undefined}
      accountKept={keepsAccount(thread, provider, accounts, infoOf(thread.machineId ?? primaryId())?.version)}
      onAccountChange={coordinator ? running ? undefined : (instance) => switchHarness({ ...provider, instance: instance ?? 'default' }, model ?? undefined, effort ?? undefined) : (instance) => chooseTarget({ ...provider, instance: instance ?? 'default' }, model ?? undefined, effort ?? undefined, instance === null)}
      model={model ?? undefined}
      effort={effort ?? undefined}
      onModelChange={coordinator ? running ? undefined : (model, effort) => switchHarness(provider, model, effort) : (model, effort) => setThreadModel(threadId, model, effort, thread.machineId)}
      onProviderChange={coordinator ? running ? undefined : (next, choice) => switchHarness(next, choice?.model, choice?.effort) : (next, choice) => chooseTarget(next, choice?.model, choice?.effort, next.kind === 'acp' ? false : !choice?.pinAccount)}
      catalogLoading={catalogLoading === catalogKey}
      loadPickerRefusals={async (target) => {
        const client = threadClientOrNull(threadId, thread.machineId)
        return client ? loadPickerRefusals(client, target, ownProjectId(thread), thread.provider_session_id ?? undefined) : {}
      }}
      onReloadModels={async (force) => {
        // The account catalog only updates the selected row. Refresh the other agents on this machine too.
        const projectId = ownProjectId(thread)
        await Promise.all([
          loadCatalog(threadId, provider, projectId, force, thread.machineId),
          thread.machineId ? loadMachineLists(thread.machineId, force, projectId) : loadProviders(force, projectId),
        ])
      }}
      onBrowseCatalog={async (next, force) => requireThreadClient(threadId, thread.machineId).call('providers.accounts.catalog', {
        provider: next, project_id: ownProjectId(thread), force_refresh: force,
      })}
      placeholderEnter={placeholderEnter}
      above={<><AsideStack threadId={threadId} ask={askThread} />{armed && <ArmedSwitch threadId={threadId} machineId={thread.machineId} armedSwitchId={target?.armed_switch_id} thread={thread} target={armed} accounts={accounts} onCancel={() => chooseTarget(thread.provider, thread.model ?? undefined, thread.effort ?? undefined, true)} />}<BranchNotice thread={thread} active={running} /><SnoozeStrip thread={thread} /></>}
      machinePicker={thread.machineId ? <ThreadMachine machineId={thread.machineId} testId="composer-machine" /> : undefined}
      remoteMachineName={thread.machineId && thread.machineId !== machineHub().localMachineId ? machineNameOf(thread.machineId) ?? 'another machine' : undefined}
    />
  )
}

// ---- wiring: the home screen ----

/** The draft's agent, as `views/Draft.tsx:55-66` picks it. */
export function useDraftTarget(stayLocal = false) {
  const draft = useComposer((d) => d.draft)
  const projects = useApp((s) => s.projects)
  const entry = useApp(s => s.draft)
  // The project last opened or written in, in the active space; before any
  // use is recorded, the newest thread's project. Skipped once a project
  // is chosen, so an explicit pick is never overridden.
  const spaceId = useCurrentSpaceId()
  const recorded = useRecentProjects()
  const needRecent = !entry.projectId && draft.projectId === undefined
  const recentProject = useApp((s) => {
    if (!needRecent) return null
    const here = s.projects.filter((p) => !isFreeChatProject(p.id) && (spaceId === null || p.space_id === spaceId))
    return preselectedProjectId(here, s.threads, recentAtByProjectId(here, machineHub().view().projects, recorded))
  })
  const projectId = entry.projectId ? entry.projectId : draft.projectId === undefined ? recentProject ?? null : draft.projectId
  const listed = projectId ? projects.find((p) => p.id === projectId) : undefined
  // Where the chat runs (`composer/machineTarget.ts`): with one machine this is the machine you are at, at no cost. A project that
  // only another machine has runs there. A Coordinator or a task's run stays on the machine you are at.
  const machine = useMachineTarget(projectId ?? null, !stayLocal)
  const { providers, settings, accounts, acpAgents, loading: listsLoading, loaded: listsLoaded } = useMachineLists(machine.machineId)
  // The checkout the lists follow: the chosen machine's own (its path keys that machine's project accounts).
  const project = machine.remote && machine.chosen?.project ? machine.chosen.project : listed
  const available = useMemo(() => selectableProviders(providers).filter((p) => p.available), [providers])
  // Never an account this machine doesn't list: after a machine switch the picker shows what the send uses.
  const provider = useMemo(
    () => draftProvider({ stored: draft.provider, available, accounts, settings, ...(project ? { projectPath: project.path } : {}) }),
    [draft.provider, available, settings, project, accounts],
  )
  const pinAccount = !!provider && draftSendAccount(draft.provider, provider).pin
  const preferred = draft.mode ?? settings?.default_permission_mode ?? 'supervised'
  const status = provider ? available.find((p) => p.kind === provider.kind) : undefined
  const mode: PermissionMode = onlyFullAccess(status ?? provider?.kind) ? 'full-access' : status && !status.supported_permission_modes.includes(preferred) ? status.supported_permission_modes[0] ?? preferred : preferred
  const useWorktree = !projectId ? false : draft.worktree ?? project?.worktrees_default ?? settings?.worktrees_default ?? false
  return { draft, baseBranch: entry.baseBranch, projectId, project, listed, machine, providers, accounts, acpAgents, listsLoading, listsLoaded, provider, pinAccount, mode, status, useWorktree, choice: provider ? draft.models[draftModelKey(provider)] : undefined }
}

/** What the new chat screen (`Draft.tsx`) adds to the draft composer: an attached Up next task, the pick-up's keyboard entry
 *  and the launch record for the send transition. */
export interface DraftExtras {
  footer?: ReactNode
  /** Sends through `tasks.items.send` (Send to agent) instead of `threads.create`; Send works with nothing typed. */
  task?: TaskItem | null
  placeholder?: string
  onEmptyDown?: () => boolean
  focusRef?: (focus: () => void) => void | (() => void)
  /** The send has a thread id: record where the prompt was, before the page switches. */
  onLaunch?: (threadId: string, snapshot: ComposerSnapshot | undefined) => void
  /** The send started the task's run. */
  onTaskSent?: () => void
}

export function DraftComposer({ tray, extras = {} }: { tray?: ReactNode; extras?: DraftExtras }) {
  const advanceChord = useCommandChord('steer-or-send-and-advance')
  const pane = usePaneAccess()
  /** The last background start's feedback line (#256), read by `onAdvance` after the send resolves. */
  const backgroundNote = useRef<string | undefined>(undefined)
  // The new chat mounts this directly (not through `Composer`), so it loads the agents itself.
  const status = useApp((s) => s.status)
  useEffect(() => {
    if (status === 'open') ensureLoaded()
  }, [status])
  const coordinator = useApp(s => s.draft.purpose === 'coordinator')
  const { projectId, project, machine, providers, accounts, acpAgents, listsLoading: loading, provider, pinAccount, mode, useWorktree, choice, draft, baseBranch } = useDraftTarget(coordinator || !!extras.task)
  const draftProviders = useMemo(() => selectableProviders(providers, provider?.kind), [providers, provider?.kind])
  // Plan or Debug for the new chat (#111). A task run and the Coordinator have no create field
  // for it, so their composer shows no picker and their thread starts in Default.
  const interactionMode: InteractionMode = !coordinator && !extras.task && (draft.interactionMode === 'plan' || draft.interactionMode === 'debug') ? draft.interactionMode : 'default'
  // An unedited group spans every target member without needing to translate any source paths, even offline.
  const groupNeedsMapping = machine.groupPathsReady === false && draft.group?.projectId === projectId &&
    (draft.group.members !== null || Object.keys(draft.group.baseBranches).length > 0)
  // The chip's machine, local or not: a merged project row otherwise resolves to the row's owner, whatever the chip says.
  const chosenMachine = machine.chosen?.machineId, chosenProject = machine.chosen?.projectId
  const listsOn = useMemo(() => (chosenMachine ? { id: chosenMachine, ...(chosenProject ? { projectId: chosenProject } : {}) } : undefined), [chosenMachine, chosenProject])
  useLayoutEffect(() => {
    if (!pane.frozen && chosenMachine) return registerDraftSessionScope(pane.id, projectId, chosenMachine)
  }, [pane.frozen, pane.id, projectId, chosenMachine])
  // Model comparison (#42): git projects only, never a task run or the Coordinator. The routes live
  // on the draft, so moving it to another machine's project keeps the set.
  const compareEnabled = !!projectId && !coordinator && !extras.task && !!(project?.is_git || (project && isGroupProject(project)))
  const compareSelections = useMemo(() => normalizeCompare(draft.compare), [draft.compare])
  const currentRoute: CompareSelection = {
    provider: provider ?? { kind: 'claude-code', instance: 'default' },
    ...(accounts.find((a) => provider && a.provider.kind === provider.kind && a.provider.instance === provider.instance)?.key
      ? { accountKey: accounts.find((a) => provider && a.provider.kind === provider.kind && a.provider.instance === provider.instance)!.key! }
      : {}),
    pinAccount,
    model: choice?.model,
    effort: choice?.effort,
  }
  // First-turn prewarm (#116): this draft's thread id is chosen now, not at
  // send, so the daemon can start the provider session the first message
  // would use while it is being written. The send below carries the same
  // id, and the daemon adopts the session only when the turn starts exactly
  // as predicted. A plain local chat only: a Coordinator, a task run, or a
  // chat on another machine starts cold, as does a daemon too old to honour
  // client ids. A model comparison starts cold too: each run gets its own
  // id and worktree. The daemon itself refuses the shapes it cannot predict
  // (worktrees, group projects, additional folders, a branch switch, a
  // refused provider).
  const draftThreadId = useRef(uuidv7())
  const draftSent = useRef(false)
  const [draftHasText, setDraftHasText] = useState(false)
  const prewarmAccount = provider ? draftSendAccount(draft.provider, provider).provider : null
  const prewarmKey = !coordinator && !extras.task && compareSelections.length <= 1 && !machine.remote && !pane.frozen && provider && draftHasText
    ? JSON.stringify([status, projectId ?? null, prewarmAccount, pinAccount, mode, choice?.model ?? null, choice?.effort ?? null, useWorktree, baseBranch ?? null])
    : null
  useEffect(() => {
    if (!prewarmKey || !provider || !prewarmAccount) return
    draftSent.current = false
    const client = localClient()
    if (!client || !optimisticCreates(getNav().version)) return
    const threadId = draftThreadId.current
    const params = {
      thread_id: threadId,
      ...(projectId ? { project_id: projectId } : {}),
      provider: prewarmAccount,
      pin_account: pinAccount,
      permission_mode: mode,
      model: choice?.model,
      effort: choice?.effort,
      use_worktree: useWorktree,
      base_branch: baseBranch ?? undefined,
    }
    // Settle first: picking through models or modes must not spawn a
    // process per click. Then refresh while composing, so a long first
    // message does not outlive the daemon's expiry. Every failure is
    // silent: prewarm is only a head start.
    const timer = setTimeout(() => { void client.call('threads.prewarm', params).catch(() => {}) }, 400)
    const refresh = setInterval(() => { void client.call('threads.prewarm', params).catch(() => {}) }, 120_000)
    return () => { clearTimeout(timer); clearInterval(refresh) }
    // The key carries every parameter the call sends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prewarmKey])
  useEffect(() => {
    // Switching to a model comparison releases any session warmed for the
    // single chat, after the same settle the prewarm itself uses.
    if (compareSelections.length <= 1 || draftSent.current) return
    const timer = setTimeout(() => {
      const client = localClient()
      if (client) void client.call('threads.prewarm_cancel', { thread_id: draftThreadId.current }).catch(() => {})
    }, 400)
    return () => clearTimeout(timer)
  }, [compareSelections.length])
  useEffect(() => () => {
    // Leaving the draft without sending releases its session now instead
    // of at the daemon's expiry. A send in flight keeps it: the daemon
    // adopts or discards it as the first turn starts.
    if (draftSent.current) return
    const client = localClient()
    if (client) void client.call('threads.prewarm_cancel', { thread_id: draftThreadId.current }).catch(() => {})
  }, [])

  return (
    <ComposerView
      key={`${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`}
      draftKey={`${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`}
      placeholder={extras.placeholder ?? (coordinator ? 'Describe the outcome, constraints, and what success looks like' : undefined)}
      projectId={projectId ?? undefined}
      workspaceProjectId={machine.chosen?.projectId ?? projectId ?? undefined}
      workspaceMachineId={machine.machineId}
      above={tray}
      checkoutBranch={useWorktree ? undefined : baseBranch}
      launch
      allowEmptySend={!!extras.task}
      onEmptyChange={(empty) => setDraftHasText(!empty)}
      onEmptyDown={extras.onEmptyDown}
      focusRef={extras.focusRef}
      mode={mode}
      onModeChange={(m) => patchDraft({ mode: m }, pane.id)}
      interactionMode={coordinator || extras.task ? undefined : interactionMode}
      onInteractionModeChange={(m) => patchDraft({ interactionMode: m }, pane.id)}
      provider={provider}
      providers={draftProviders}
      accounts={accounts}
      acpAgents={acpAgents}
      model={choice?.model}
      effort={choice?.effort}
      onModelChange={async (model, effort) => {
        if (!provider) return
        const stored = normalizeCompare(getData(pane.id).draft.compare)
        patchDraft({
          models: { ...getData(pane.id).draft.models, [draftModelKey(provider)]: { model, effort } },
          // The comparison entry that was the primary route follows the chip, effort included.
          ...(stored.length ? { compare: retargetCompare(stored, currentRoute, { ...currentRoute, model, effort }) } : {}),
        }, pane.id)
      }}
      onProviderChange={async (next, nextChoice) => {
        const nextKey = draftModelKey(next)
        const models = nextChoice ? { ...getData(pane.id).draft.models, [nextKey]: nextChoice } : getData(pane.id).draft.models
        const nextStatus = providers.find((item) => item.kind === next.kind)
        // A Full-access-only harness (Antigravity) gets Full access from the derived mode; the draft keeps its own choice for switching back.
        const keepMode = !nextStatus || onlyFullAccess(nextStatus) || nextStatus.supported_permission_modes.includes(mode)
        const stored = normalizeCompare(getData(pane.id).draft.compare)
        const accountKey = accounts.find((a) => a.provider.kind === next.kind && a.provider.instance === next.instance)?.key
        const pin = next.kind === 'acp' ? true : nextChoice?.pinAccount ?? next.instance !== 'default'
        patchDraft({
          provider: { ...next, pinAccount: pin },
          models,
          ...(keepMode ? {} : { mode: nextStatus!.supported_permission_modes.includes('supervised') ? 'supervised' : nextStatus!.supported_permission_modes[0] ?? mode }),
          ...(stored.length ? {
            compare: retargetCompare(stored, currentRoute, {
              provider: next,
              ...(accountKey ? { accountKey } : {}),
              pinAccount: pin,
              model: nextChoice?.model ?? models[nextKey]?.model,
              effort: nextChoice?.effort ?? models[nextKey]?.effort,
            }),
          } : {}),
        }, pane.id)
      }}
      catalogLoading={loading}
      loadPickerRefusals={async (target) => {
        const client = projectClientOrNull(projectId ?? undefined, machine.machineId) ?? localClient()
        return client ? loadPickerRefusals(client, target, projectId ?? undefined) : {}
      }}
      onBrowseCatalog={async (next, force) => {
        const client = projectClientOrNull(projectId ?? undefined, machine.machineId) ?? localClient()
        if (!client) throw new Error('Reconnect and try again.')
        return client.call('providers.accounts.catalog', {
          provider: next,
          ...(projectId ? { project_id: projectId } : {}),
          force_refresh: force,
        })
      }}
      onReloadModels={(force) => machine.machineId ? loadMachineLists(machine.machineId, force, machine.chosen?.projectId) : loadProviders(force, projectId ?? undefined).then(() => {})}
      machinePicker={<><MachinePicker target={machine} />{extras.footer}</>}
      uploadMachine={machine.remote ? machine.machineId : undefined}
      uploadWaits={machine.remote && !machine.reachable}
      agentsOn={machine.remote ? machine.chosen?.name : undefined}
      remoteMachineName={machine.remote ? machine.chosen?.name ?? 'another machine' : undefined}
      listsOn={listsOn}
      sendDisabled={!provider || groupNeedsMapping || (coordinator && !projectId) || (compareSelections.length > 1 && !compareEnabled)}
      sendDisabledReason={compareSelections.length > 1 && !compareEnabled ? 'Comparing models needs a git project. Clear the comparison in the model picker or pick a git project.' : groupNeedsMapping ? machine.groupPathsError ?? 'Matching repositories on the selected machine…' : !provider ? machine.remote && !machine.reachable ? `${machine.chosen?.name} is offline and its agents have not been seen yet.` : 'Choose an available agent before sending.' : coordinator && !projectId ? 'Choose a project for the Coordinator.' : undefined}
      advanceHint={coordinator || extras.task || !advanceChord ? undefined : `Start in background ${chordCaps(advanceChord).join('')}`}
      compare={compareEnabled || compareSelections.length > 1 ? {
        selected: compareSelections,
        onToggle: (clicked) => {
          const next = toggleCompare(compareSelections, currentRoute, clicked)
          const sole = soleCompareRoute(next, currentRoute)
          if (!sole) return patchDraft({ compare: next }, pane.id)
          // Unchecking the current model left one route standing: it becomes the draft's
          // route, so the ordinary send runs it instead of the unchecked model.
          const soleStatus = providers.find((item) => item.kind === sole.provider.kind)
          const keepMode = !soleStatus || onlyFullAccess(soleStatus) || soleStatus.supported_permission_modes.includes(mode)
          patchDraft({
            compare: next,
            provider: { ...sole.provider, pinAccount: sole.provider.kind === 'acp' ? true : sole.pinAccount ?? sole.provider.instance !== 'default' },
            models: { ...getData(pane.id).draft.models, [draftModelKey(sole.provider)]: { model: sole.model, effort: sole.effort } },
            ...(keepMode ? {} : { mode: soleStatus!.supported_permission_modes.includes('supervised') ? 'supervised' : soleStatus!.supported_permission_modes[0] ?? mode }),
          }, pane.id)
        },
        onClear: () => patchDraft({ compare: null }, pane.id),
      } : undefined}
      onAdvance={() => backgroundNote.current}
      onSend={async (message, _delivery, snapshot, advance) => {
        // Writing the first message is use: the next new chat starts here.
        recordProjectUse(projectId, machineHub().view().projects)
        backgroundNote.current = undefined
        // The draft instance this send owns; late drops below leave a newer draft alone.
        const sentToken = drafts.token(`${pane.id}:${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`)
        if (!provider) return
        // A new chat is made on the machine the user is at, or on the one the machine chip names (`composer/machineTarget.ts`).
        const target = machine.remote && !coordinator && !extras.task ? machine.chosen : undefined
        const client = localClient()
        if (!client) throw new Error('Reconnect and try again.')
        if (machine.show && machine.chosen) chooseMachine(machine.key, machine.chosen.machineId, pane.id, undefined, { manual: false })
        // Enter starts the chat on this frame (`composer/newChats.ts`): the thread id is ours, the page switches and the
        // prompt flies into its bubble while the daemon makes the thread behind it.
        const threadId = draftThreadId.current
        draftSent.current = true
        draftThreadId.current = uuidv7()
        const owner = activeEnvironment()
        const live = () => localClient() === client && owner === activeEnvironment()
        // A daemon before 0.15.0 ignores the client's ids and names the thread itself: it gets the awaited create.
        // Another machine honours the ids too (every machine in a network is new enough to be in it).
        const optimistic = target ? true : optimisticCreates(getNav().version)
        const ids = (messageId: string) => (optimistic ? { thread_id: threadId, message_id: messageId } : {})
        // Background start (#256): the advance chord on a plain new chat creates the thread and stays on this
        // draft, whose project, workspace mode, and base branch the draft state already holds. Task and
        // Coordinator sends keep switching to their thread.
        const background = !!advance && !extras.task && !coordinator
        const launch = async (thread: Thread, worktree: boolean, create: NewChatCreate, sent: UserMessage = message) => {
          // The quoted source belongs to this one chat (#290): cleared once the create is accepted,
          // so a refused create keeps it for the retry and the next new chat starts clean.
          const clearQuotedFrom = () => { if (draft.quotedFrom) patchDraft({ quotedFrom: null }, pane.id) }
          const draftKey = `${pane.id}:${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`
          if (background) {
            // Awaited, so a refused create keeps the draft and its error here; a create queued for an away
            // machine is accepted locally and starts when that machine returns.
            const result = await create(sent, crypto.randomUUID())
            clearQuotedFrom()
            // Dispatched or queued: the draft leaves the list now, flushed.
            drafts.drop(draftKey, true, sentToken)
            if (!live()) return
            backgroundNote.current = isQueuedCreate(result)
              ? result.queued.held
                ? `Waiting for ${target?.name ?? 'the other machine'} · keep Koko open to send its attachments`
                : `Queued for ${target?.name ?? 'the other machine'}, it starts when that machine is back`
              : 'Started in the background'
            await refreshLists()
            return
          }
          if (!optimistic) {
            const id = createdThreadId(await create(sent, crypto.randomUUID()))
            clearQuotedFrom()
            drafts.drop(draftKey, true, sentToken)
            if (!id || !live()) return
            extras.onLaunch?.(id, snapshot)
            await refreshLists()
            if (live()) void selectPaneThread(pane.id, id)
            return
          }
          if (target && target.state !== 'online') {
            // An away machine's chat is saved in this machine's outbox before the draft page is
            // left: a failed local write throws here, so the draft and its attachments stay put
            // with the error and no waiting chat is shown. A context switch during the write
            // publishes nothing into the new context; the stored item restores on return.
            const messageId = crypto.randomUUID()
            const result = await create(sent, messageId)
            if (!live()) return
            clearQuotedFrom()
            drafts.drop(draftKey, true, sentToken)
            extras.onLaunch?.(threadId, snapshot)
            let first = true
            launchNewChat({ paneId: pane.id, threadId, thread, message: sent, worktree, messageId, machine: { id: target.machineId, name: target.name }, create: async (firstMessage, firstId) => {
              if (first) { first = false; return result }
              return create(firstMessage, firstId)
            } })
            return
          }
          // The create runs behind the page switch and can wait on uploads: retain the
          // draft, persisted and listed, until it answers. A remote machine that goes away
          // mid-create gets the chat through this machine's outbox (`createOnMachine`), and the
          // page already open turns to waiting; a failed queue write shows "This chat could not
          // start" there with the message kept and Retry, rather than moving the person back. A reload in that window
          // restores it whole; a dispatched turn drops it, flushed, with no duplicate.
          clearQuotedFrom()
          drafts.retain(draftKey, sentToken)
          extras.onLaunch?.(threadId, snapshot)
          launchNewChat({ paneId: pane.id, threadId, thread, message: sent, worktree, ...(target ? { machine: { id: target.machineId, name: target.name } } : {}), create: async (first, messageId) => {
            const result = await create(first, messageId)
            drafts.drop(draftKey, true, sentToken)
            return result
          } })
        }
        const account = draftSendAccount(draft.provider, provider).provider
        const base = { id: threadId, provider: account, model: choice?.model, effort: choice?.effort, permissionMode: mode, interactionMode, message, quotedFrom: draft.quotedFrom ?? undefined }
        const task = extras.task
        if (task && !coordinator) {
          // `RunComposer`'s single-task send: the thread is recorded as the task's next run and the task becomes running.
          if (!projectId) throw new Error('Choose a project to run this task in.')
          // The task leads the message as its chip, as the daemon would add it, so the first bubble shows it at once.
          const pending = task.pending_followup?.trim()
          const chip = { type: 'mention' as const, name: task.key, path: `koko://task/${task.id}`, display_name: `${task.key} ${task.title}` }
          const sent = { ...message, parts: [chip, ...(pending ? [{ type: 'text' as const, text: pending }] : []), ...message.parts] }
          await launch(optimisticThread({ ...base, projectId, title: task.title }), useWorktree, async (first, messageId) => {
            const result = await client.call('tasks.items.send', {
              id: task.id,
              provider: account,
              model: choice?.model,
              effort: choice?.effort,
              permission_mode: mode,
              use_worktree: useWorktree,
              base_branch: baseBranch ?? null,
              project_id: projectId,
              message: first,
              note_ids: [...new Set([...task.note_ids, ...(task.source_note_id ? [task.source_note_id] : [])])],
              ...ids(messageId),
            })
            if (live()) {
              upsertTask(result.task)
              extras.onTaskSent?.()
            }
            return result.thread_id
          }, sent)
          return
        }
        if (coordinator) {
          const available = providers.find(p => p.kind === provider.kind && p.available)
          if (!projectId || !available) throw new Error('Choose a project and an available harness.')
          // A Coordinator plans the attached task rather than running it: the task goes in as a mention, which the daemon
          // expands for the provider.
          const lead = task ? [{ type: 'mention' as const, name: task.key, path: `koko://task/${task.id}`, display_name: `${task.key} ${task.title}` }] : []
          const sent = lead.length ? { ...message, parts: [...lead, ...message.parts] } : message
          // The project has its Coordinator already: the message is an ordinary send to it.
          const existing = getState().threads.find(t => t.coordinator_project_id === projectId)
          if (existing) {
            const draftKey = `${pane.id}:coordinator:${projectId}`
            drafts.retain(draftKey, sentToken)
            void selectPaneThread(pane.id, existing.id)
            const sendId = await sendToThread(existing.id, sent, 'send')
            // The retained draft leaves once the daemon accepts the send (or queues
            // it); a failure keeps it listed beside the bubble's Retry.
            const settle = () => {
              const state = pendingFor(existing.id).find((p) => p.id === sendId)?.state
              if (state !== 'accepted' && state !== 'waiting' && state !== 'waiting_update') return false
              drafts.drop(draftKey, true, sentToken)
              return true
            }
            if (!settle()) {
              const unsubscribe = subscribePending(() => { if (settle()) unsubscribe() })
            }
            if (task) extras.onTaskSent?.()
            return
          }
          // `coordinator.open` takes the opening words as text: an image alone would never reach it.
          if (!openingMessageText(sent)) throw new Error('Tell the Coordinator about the project first.')
          const params = coordinatorOpenParams({ projectId, provider: available, instance: provider.instance, model: choice?.model, effort: choice?.effort, permissionMode: mode, openingMessage: openingMessageText(sent) })
          const projectName = getState().projects.find(p => p.id === projectId)?.name ?? 'Project'
          await launch(optimisticThread({ ...base, provider: params.provider, projectId, message: sent, title: `${projectName} coordinator`, coordinatorProjectId: projectId }), false, async (first, messageId) => {
            const result = await client.call('coordinator.open', { ...params, opening_message: openingMessageText(first), ...ids(messageId) })
            if (!optimistic || result.thread.id === threadId) { if (task && live()) extras.onTaskSent?.(); return result.thread.id }
            // Another client opened this project's Coordinator first: the message goes to that one, and the page follows it.
            await client.call('threads.send', { thread_id: result.thread.id, message: first, message_id: messageId })
            newChats.forget(threadId)
            removePending(threadId, messageId)
            if (task && live()) extras.onTaskSent?.()
            if (live() && getPane(pane.id)?.selectedId === threadId) void selectPaneThread(pane.id, result.thread.id)
          }, sent)
          return
        }
        // Model comparison (#42): one prompt, one thread and worktree per selected route, linked by a
        // shared group id. Each run launches on its own, so a failure lands on that run's thread as its
        // "Not sent" bubble and never cancels the others. Git projects only (the picker only offers it
        // there); a draft that moved to a non-git or free chat keeps its routes but cannot fan out.
        if (compareSelections.length > 1) {
          if (!compareEnabled || !projectId) throw new Error('Comparing models needs a git project, so each run gets its own worktree. Clear the comparison or pick a git project.')
          const unavailable = unavailableCompareKind(compareSelections, providers)
          if (unavailable) throw new Error(`${PROVIDER_LABEL[unavailable]} is not available ${target ? `on ${target.name}` : 'here'}, so its comparison run cannot start. Clear it or pick another model.`)
          const groupId = uuidv7()
          const runs = compareSelections.map((selection) => resolveCompareRun(selection, accounts))
          patchDraft({ compare: null, ...(draft.quotedFrom ? { quotedFrom: null } : {}) }, pane.id)
          // Retained until a run's create answers, like the single launch above.
          drafts.retain(`${pane.id}:project:${projectId}`, sentToken)
          runs.forEach((run, index) => {
            const runThreadId = uuidv7()
            const runStatus = providers.find((item) => item.kind === run.provider.kind)
            const runMode: PermissionMode = onlyFullAccess(runStatus ?? run.provider.kind)
              ? 'full-access'
              : runStatus && !runStatus.supported_permission_modes.includes(mode)
                ? runStatus.supported_permission_modes[0] ?? mode
                : mode
            const optimistic = optimisticThread({
              id: runThreadId, provider: run.provider, model: run.model, effort: run.effort,
              permissionMode: runMode, interactionMode, message, projectId, quotedFrom: draft.quotedFrom ?? undefined,
              comparisonGroupId: groupId,
            })
            const thread: StateThread = target
              ? { ...optimistic, machineId: target.machineId, ...(target.projectId ? { ownProjectId: target.projectId } : {}), ...(target.state === 'online' ? {} : { offline: true }) }
              : optimistic
            const params = {
              provider: run.provider,
              pin_account: run.pinAccount,
              permission_mode: runMode,
              interaction_mode: interactionMode,
              model: run.model,
              effort: run.effort,
              ...draftBranchParams(true, baseBranch),
              ...(project && isGroupProject(project)
                ? groupCreateParams(project, target
                    ? mappedGroupChoice(draft.group, projectId, draft.groupPaths?.[groupPathsKey(machine.key, projectId, target.machineId)])
                    : choiceFor(draft.group, project.id), true)
                : {}),
              ...(draft.quotedFrom ? { quoted_from: draft.quotedFrom } : {}),
              comparison_group_id: groupId,
              message,
            }
            if (index === 0 && !background) extras.onLaunch?.(runThreadId, snapshot)
            launchNewChat({
              paneId: pane.id, threadId: runThreadId, thread, message, worktree: true,
              select: index === 0 && !background,
              ...(target ? { machine: { id: target.machineId, name: target.name } } : {}),
              create: async (_first, messageId) => {
                const result = target
                  ? await createOnMachine(target, { ...(target.projectId ? { project_id: target.projectId } : {}), ...params, message: _first, thread_id: runThreadId, message_id: messageId })
                  : await client.call('threads.create', { project_id: projectId, ...params, message: _first, thread_id: runThreadId, message_id: messageId })
                drafts.drop(`${pane.id}:project:${projectId}`, true, sentToken)
                return result
              },
            })
          })
          if (background) backgroundNote.current = `${runs.length} comparison runs started in the background, each in its own worktree`
          return
        }
        const freeChat = !projectId
        if (target) {
          // The chat is made on another machine; if that machine is away the create waits in the outbox ("Waiting for satyamas").
          const thread: StateThread = {
            ...optimisticThread({ ...base, projectId: projectId ?? FREE_CHAT_PROJECT_ID }),
            machineId: target.machineId,
            ...(target.projectId ? { ownProjectId: target.projectId } : {}),
            ...(target.state === 'online' ? {} : { offline: true }),
          }
          await launch(thread, useWorktree && !freeChat, (first, messageId) => createOnMachine(target, {
            ...(target.projectId ? { project_id: target.projectId } : {}),
            provider: account,
            pin_account: pinAccount,
            permission_mode: mode,
            interaction_mode: interactionMode,
            model: choice?.model,
            effort: choice?.effort,
            ...draftBranchParams(useWorktree && !freeChat, baseBranch),
            ...(project && isGroupProject(project) ? groupCreateParams(project, mappedGroupChoice(draft.group, projectId!, draft.groupPaths?.[groupPathsKey(machine.key, projectId!, target.machineId)]), useWorktree) : {}),
            ...(draft.quotedFrom ? { quoted_from: draft.quotedFrom } : {}),
            message: first,
            thread_id: threadId,
            message_id: messageId,
          }))
          return
        }
        await launch(optimisticThread({ ...base, projectId: projectId ?? FREE_CHAT_PROJECT_ID }), useWorktree && !freeChat, async (first, messageId) => {
          return await client.call('threads.create', {
            ...(projectId ? { project_id: projectId } : {}),
            provider: account,
            pin_account: pinAccount,
            permission_mode: mode,
            interaction_mode: interactionMode,
            model: choice?.model,
            effort: choice?.effort,
            ...draftBranchParams(useWorktree, baseBranch),
            // A group project: the repositories this chat gets and their branches (`groups/tray.ts`), next to the client ids.
            ...(project && isGroupProject(project) ? groupCreateParams(project, choiceFor(draft.group, project.id), useWorktree) : {}),
            // The project folders this chat gets (#997): sent only when the person changed the default.
            ...(project && supportsProjectRoots(client.info?.features) ? rootsCreateParams(project, rootsChoiceFor(draft.roots, project.id)) : {}),
            ...(draft.quotedFrom ? { quoted_from: draft.quotedFrom } : {}),
            message: first,
            ...ids(messageId),
          })
        })
      }}
    />
  )
}

// ---- the shell ----

interface Attachment {
  id: string
  name: string
  media_type: string
  size: number
  /** Inline label (`image1`) the prompt can mention as `@image1`. */
  label: string
  path: string
  /** A pasted image's content digest, so pasting the same picture twice attaches it once (`composer/attached.ts`). */
  hash?: string
  /** The machine its upload is on (`ComposerViewProps.uploadMachine`; unset or '' for the default). */
  machine?: string
  /** The asset on `machine` once a machine switch uploaded it again; `id` stays the tile's identity. */
  asset?: string
  /** Its upload is gone and its bytes could not be read again: re-attach or remove it before sending (`composer/promptDraft.ts`). */
  stale?: boolean
  /** Restored from a sent prompt: the upload is the original thread's, so draft cleanup never deletes it (`composer/promptDraft.ts`). */
  borrowed?: boolean
}

/** Text and attachments kept per thread or project while the composer is away (`composer/drafts.ts`). */
const EMPTY_MODELS: ProviderModel[] = []
const NO_TOKEN_REFS: TokenReference[] = []
/** Keys the composer handles before native editing: completion navigation, send, and Cmd/Ctrl+V (image and large-text paste). */
const COMPOSER_KEYS = chordKeys(['up', 'down', 'left', 'right', 'home', 'end', 'enter', 'tab', 'escape', 'mod+v'])
const drafts = createDraftStore<Attachment>(
  () => loadEnvironmentPreference<[string, StoredDraft<Attachment>][]>('koko.composer.drafts', []),
  (entries) => saveEnvironmentPreference('koko.composer.drafts', entries),
  400,
  (keys) => setComposerDrafts(sidebarDraftKeys(keys)),
)
// A reload mid-send restores the persisted draft here: list it in the sidebar at once, before any
// composer mounts, so navigating away never strands it. A completed send drops and flushes it, and the
// mark follows the store, so no duplicate draft is left behind.
setComposerDrafts(sidebarDraftKeys(drafts.keys()))
// A thread that finished moving to another machine continues under a new id there; its unsent draft
// follows (`drafts.carryThread`), whether or not the thread is open, so the move never eats the
// half-written message. Only a confirmed departure carries: a move that fails or is kept here
// leaves the draft where it was, and a replayed list finds nothing left under the old id.
let carriedFor: StateThread[] | null = null
let carriedOpen: string | null = null
subscribe(() => {
  const { threads, open } = getState()
  const openKey = open.thread ? `${open.thread.id}:${open.thread.moved?.state ?? ''}:${open.thread.moved?.peer_thread_id ?? ''}` : null
  if (threads === carriedFor && openKey === carriedOpen) return
  carriedFor = threads
  carriedOpen = openKey
  const listed: StateThread[] = open.thread && !threads.some((thread) => thread.id === open.thread!.id)
    ? [...threads, open.thread as StateThread]
    : threads
  for (const thread of listed) {
    const target = draftCarryTarget(thread)
    if (!target) continue
    const local = machineHub().localMachineId
    // Pending pin results follow the continued thread too, even when the
    // departed thread is not open to observe the confirmed move. Pin
    // identities name this machine `local`, never its machine id.
    rekeyMessagePinSpoken(
      { machine: !thread.machineId || thread.machineId === local ? 'local' : thread.machineId, thread: thread.id },
      { machine: target.machineId === local ? 'local' : target.machineId, thread: target.threadId },
    )
    // Queued paste results follow the continued thread too, even when the
    // departed composer is not open to observe the confirmed move.
    rekeyPasteSpoken(
      pasteSpokenIdentity({ paneId: '', draftKey: '', threadId: thread.id, machineId: thread.machineId }),
      pasteSpokenIdentity({ paneId: '', draftKey: '', threadId: target.threadId, machineId: target.machineId }),
    )
    drafts.carryThread(thread.id, target.threadId, target.machineId, (attachment) => {
      // The upload lives on the machine the thread left. Naming that machine makes the continued
      // composer's machine-switch effect upload it again there; one that cannot be read back is
      // flagged by name for re-attach instead of vanishing. Already on the target: leave it.
      if (attachment.machine === target.machineId && target.machineId !== local) return attachment
      const machine = target.machineId === local ? '' : attachment.machine || thread.machineId || local || 'another-machine'
      return machine === (attachment.machine ?? '') ? attachment : { ...attachment, machine }
    })
  }
})

/** Pasted keys the person chose to keep as text (this session, in memory only): they are not flagged again. */
const keptSecrets = new Set<string>()

export interface ComposerViewProps {
  draftKey: string
  /** Explicit branch switch requested for this draft's checkout. */
  checkoutBranch?: string
  /** Enables @ files and the skill catalog (`views/Composer.tsx` `projectId`). */
  projectId?: ProjectId
  /** The project id on `workspaceMachineId`, when it differs from the listed `projectId` (a draft aimed at another machine). */
  workspaceProjectId?: ProjectId
  /** The machine that owns the thread or draft project; unset is the machine the user is at. Ids repeat across machines. */
  workspaceMachineId?: MachineId
  currentThreadId?: string
  /** The open thread: its slash commands (`composer/commands.ts`) replace the home screen's. */
  thread?: StateThread
  placeholder?: string
  running?: boolean
  /** One or more Pal consultations are active in this regular thread. */
  palConsultationsRunning?: boolean
  /** `running` only because a send has not been answered yet: Enter still queues behind it, but the button shows that send
   *  in flight, not Stop (there is no turn to stop yet). */
  starting?: boolean
  /** Stops the running turn; a rejection clears the stopping state and shows the problem. */
  onStop?: () => Promise<void> | void
  /** Sends; resolves with the pending send's id when there is one. `advance` is the send-and-advance chord (#256):
   *  the draft composer starts the thread in the background instead of switching to it. */
  onSend: (message: UserMessage, delivery: 'send' | 'queue' | 'steer', snapshot?: ComposerSnapshot, advance?: boolean) => Promise<string | void>
  /** After an advance send the daemon accepted (or queued locally): move on. Returns a feedback line to show, if any.
   *  A failed send never reaches here; the composer keeps the draft and its failure surface. */
  onAdvance?: (sendId: string | void) => Promise<string | void> | string | void
  /** A typed `/btw <question>`: a side question for a helper model, never a message to the agent. Absent sends
   *  `/btw` as typed (a daemon without `threads.aside`, a draft, a subagent). */
  onAside?: (question: string) => void
  /** The recorded chord's name for the Send tooltip (`Send & next ⌘↵` by default); absent hides the hint. */
  advanceHint?: string
  canSteer?: boolean
  sendDisabled?: boolean
  sendDisabledReason?: string
  readOnly?: boolean
  lockMode?: boolean
  allowModeReselect?: boolean
  mode: PermissionMode
  onModeChange: (mode: PermissionMode) => void
  /** Interaction mode (#111) for an existing thread; absent hides the chip (a new chat picks it after creation). */
  interactionMode?: InteractionMode
  onInteractionModeChange?: (mode: InteractionMode) => void
  provider: ProviderInstance | null
  providers: ProviderStatus[]
  accounts: import('../../../packages/koko-client/src/types.ts').AccountSummary[]
  acpAgents?: AcpAgentSummary[]
  accountFollowsDefaults?: boolean
  accountKept?: boolean
  onAccountChange?: (instance: string | null) => Promise<void>
  model?: string | null
  effort?: string | null
  onModelChange?: (model: string | undefined, effort: string | undefined) => Promise<void>
  onProviderChange?: (provider: ProviderInstance, choice?: { model?: string; effort?: string; pinAccount?: boolean }) => Promise<void>
  catalogLoading: boolean
  /** The daemon's refusal memory for a configuration (#337); pickers re-read it when they open. */
  loadPickerRefusals?: (provider: ProviderInstance) => Promise<import('../../../packages/koko-client/src/types.ts').PickerRefusals>
  onReloadModels: (force: boolean) => Promise<void>
  onBrowseCatalog?: (provider: ProviderInstance, force: boolean) => Promise<ProviderStatus>
  above?: ReactNode
  /** The draft (text and attachments) became empty or non-empty; the task dock collapses an empty one when the page is clicked. */
  onEmptyChange?: (empty: boolean) => void
  /** The new chat: the prompt and its attachments stay in place (read-only) until the send resolves, so the thread page can
   *  carry them away (`draft/Morph.tsx`), and `onSend` receives where they were on screen. */
  launch?: boolean
  /** Send is enabled with nothing typed (a task is attached: the run starts from the task). */
  allowEmptySend?: boolean
  /** ↓ in an empty editor with no completion open; true when it moved focus elsewhere (the new chat's pick-up). */
  onEmptyDown?: () => boolean
  /** Receives a function that focuses the editor (focus comes back from the pick-up). */
  focusRef?: (focus: () => void) => void | (() => void)
  /** Chat-only composer mode for Koko Pals: keeps only attach (+), text field, and send. */
  chatOnly?: boolean
  /** The placeholder's entrance (the thread composer holds it while a prompt flies off the card). */
  placeholderEnter?: PaintTransformProps
  /** The machine chip of a new chat (`composer/MachinePicker.tsx`), before the agent and model chips. */
  machinePicker?: ReactNode
  /** Attachments upload to this machine's assets (a new chat that runs there); unset is the machine the user is at. When it
   *  changes, the attachments already there upload again to the new one. */
  uploadMachine?: MachineId
  /** `uploadMachine` is offline: attachments that must move wait until it is back. */
  uploadWaits?: boolean
  /** The machine a new chat runs on when it is not this one: the agent picker lists that machine's agents and sign-ins. */
  agentsOn?: string
  /** The machine the machine chip names for a new chat, and its own project id: `/`, `$` and `@` read that machine's lists. */
  listsOn?: { id: MachineId; projectId?: ProjectId }
  /** The machine this chat runs on when it is not this computer, by name. A folder dropped here cannot be a path
   *  reference then (`composer/folderDrop.ts`); unset means this computer, where it can. */
  remoteMachineName?: string
  /** Model comparison (#42): shift-click routes in the new-thread picker; the footer shows the run count. */
  compare?: {
    selected: readonly CompareSelection[]
    onToggle: (selection: CompareSelection) => void
    onClear: () => void
  }
}

/** Where the prompt was when Send was pressed (window coordinates; `ComposerViewProps.launch`). */
export interface ComposerSnapshot {
  card: LayoutRect | null
  editor: LayoutRect | null
  text: string
  /** Visual lines in the editor. */
  lines: number
  /** The editor had more lines than it shows. */
  scrolled: boolean
  images: { id: string; src: string; rect: LayoutRect }[]
}

const LEGACY_RADIUS = 19.2
const LINE_HEIGHT = 19.6
/** Share of the window height the text field may take (`max-h-[40vh]`). */
const MAX_FIELD_SHARE = 0.4

export function ComposerView(input: ComposerViewProps) {
  const columnWidth = useMessageColumnWidth()
  // The field stops growing at 40% of the window and scrolls inside beyond that, so a long draft never covers the thread.
  const maxRows = Math.max(2, Math.floor((useNativeWindowSize().height * MAX_FIELD_SHARE) / LINE_HEIGHT))
  const pane = usePaneAccess()
  const props = { ...input, draftKey: `${pane.id}:${input.draftKey}`, readOnly: input.readOnly || pane.frozen }
  const measureOverlay = useMeasureComposerOverlay()
  const t = useTheme()
  const g = useGlass()
  const renderer = useGpuixRequired()
  const { running, provider, providers, model, effort, mode } = props
  const connected = useApp((s) => s.status === 'open')
  const saved = drafts.get(props.draftKey)
  const [text, setText] = useState(saved?.text ?? '')
  const [attachments, setAttachments] = useState<Attachment[]>(saved?.attachments ?? [])
  const [textPreviewId, setTextPreviewId] = useState<string | null>(null)
  // Citation chips quoted from the transcript (`composer/quotes.ts`); they persist with the draft.
  const fitsDraft = (quote: Quote) => quoteFitsDraft(quote, props.currentThreadId, getPane(pane.id)?.machineId)
  const [quotes, setQuotes] = useState<Quote[]>(() => saved?.quotes?.filter(fitsDraft) ?? [])
  const quotesNow = useRef(quotes)
  quotesNow.current = quotes
  const [uploading, setUploading] = useState(0)
  // What the composer holds or is uploading, read by the add paths so a repeat is skipped even mid-upload.
  const attachmentsNow = useRef(attachments)
  attachmentsNow.current = attachments
  const pendingPaths = useRef(new Set<string>())
  // Reserve names, labels and budget synchronously, before the first upload awaits.
  const pendingUploads = useRef(new Map<string, { label: string; name: string; size: number }>())
  const occupied = () => [...attachmentsNow.current, ...pendingUploads.current.values()]
  const reserve = (key: string, name: string, size: number, mediaType: string, pasted = false, preferred?: string) => {
    const taken = occupied().map(a => a.label)
    const label = preferred && !taken.includes(preferred) ? preferred : pasted ? nextPastedLabel(taken) : nextAttachmentLabel(mediaType, taken)
    pendingUploads.current.set(key, { label, name, size })
    return label
  }
  // Attachments uploading again to the machine a new chat moved to: each tile dims until its copy is there.
  const uploadTo = props.uploadMachine ?? ''
  const [moving, setMoving] = useState<ReadonlySet<string>>(() => new Set())
  const movingNow = useRef(new Set<string>())
  // A Finder drag over the card (`dragOver` in the desktop composer), eased by `DropHighlight`.
  const [dragOver, setDragOver] = useState(false)
  const [sending, setSending] = useState(false)
  // The shared stopping state (#735): button, Escape and /stop all enter it
  // through `requestStop`, repeats send no second interrupt, and it clears
  // on run end, failure, disconnect, thread change or the timeout.
  const [stopPending, setStopPending] = useState<StopPending | null>(null)
  const stopPendingRef = useRef<StopPending | null>(null)
  const clearStopping = useCallback(() => {
    stopPendingRef.current = null
    setStopPending(null)
  }, [])
  const stopActive = (!!running && !props.starting) || (!running && !!props.palConsultationsRunning)
  const stopping = stopPendingActive(stopPending, props.currentThreadId, stopActive, Date.now())
  const requestStop = () => {
    if (!props.onStop || !props.currentThreadId || props.starting || props.readOnly) return
    const threadId = props.currentThreadId
    const next = requestStopPending(stopPendingRef.current, threadId, stopActive, Date.now())
    if (!next.send) return
    stopPendingRef.current = next.pending
    setStopPending(next.pending)
    void Promise.resolve(props.onStop()).catch((e) => {
      if (stopPendingRef.current?.threadId === threadId) clearStopping()
      setError(problemLine(e, { action: running ? 'stop the turn' : 'stop the Pal consultation' }))
    })
  }
  const requestStopRef = useRef(requestStop)
  requestStopRef.current = requestStop
  const stableRequestStop = useCallback(() => requestStopRef.current(), [])
  useEffect(() => {
    if (!stopPending) return
    if (!connected || !stopActive || stopPending.threadId !== props.currentThreadId) { clearStopping(); return }
    const timer = setTimeout(clearStopping, Math.max(0, stopPending.requestedAt + STOP_PENDING_TIMEOUT_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [stopPending, connected, stopActive, props.currentThreadId, clearStopping])
  const [failure, setError] = useState<string | { message: string; branch: string } | null>(null)
  const error = typeof failure === 'string' ? failure : failure?.message
  const canResetBranch = failure && typeof failure === 'object' && failure.branch === props.checkoutBranch
  // Clear a visible refusal when the target changes. A reply that arrives later still needs to be shown.
  useEffect(() => {
    setError(previous => typeof previous === 'string' ? previous : null)
  }, [props.checkoutBranch])
  const [feedback, setFeedback] = useState<string | null>(null)
  const pastePending = useRef(false)
  // The paste-inline shortcut (Shift with the paste chord) is landing: its insert stays in the draft.
  const pasteInlinePending = useRef(false)
  const machines = useMachines()
  // The pasted-secret catcher (`composer/SecretCatch.tsx`): every recognized key in a paste queues here and
  // resolves one at a time from the head; while any key is held, nothing is saved as a draft or sent. The ref
  // moves with the state so a second paste landing before the next render still queues behind the first.
  const [secretQueue, setSecretQueueState] = useState<HeldSecret[]>([])
  const secretCatchRef = useRef<HeldSecret[]>([])
  const nextSecretIdRef = useRef(1)
  // The storing head is pinned by id, never by its value. Deleting the raw
  // text cannot drop it, advance the queue, or start the next key early.
  const secretStoringRef = useRef<number | null>(null)
  const secretStoreTokenRef = useRef<string | null>(null)
  const composerInstanceRef = useRef<string | null>(null)
  if (composerInstanceRef.current === null) composerInstanceRef.current = crypto.randomUUID()
  const composerInstanceId = composerInstanceRef.current
  const draftSecretWorkspace = useMemo<SecretWorkspace | null>(() => {
    const machine_id = props.workspaceMachineId && props.workspaceMachineId !== machineHub().localMachineId ? props.workspaceMachineId : undefined
    const workspace = props.currentThreadId
      ? { thread_id: props.currentThreadId }
      : (props.workspaceProjectId ?? props.projectId)
        ? { project_id: props.workspaceProjectId ?? props.projectId }
        : null
    return workspace ? { ...workspace, ...(machine_id ? { machine_id } : {}) } : null
  }, [props.currentThreadId, props.projectId, props.workspaceProjectId, props.workspaceMachineId])
  // Once Store is pressed the workspace is pinned until that key resolves.
  // Switching the draft machine mid-store cannot move the form, its mount
  // registration, or the completion to the new machine: success still
  // settles this queue and failure retries the workspace it failed on.
  // Cancelling back to detection releases the pin.
  const [pinnedSecretWorkspace, setPinnedSecretWorkspace] = useState<SecretWorkspace | null>(null)
  const secretWorkspace = pinnedSecretWorkspace ?? draftSecretWorkspace
  const secretWorkspaceKey = secretStoreWorkspaceKey(secretWorkspace)
  // A store outlives this composer in the shared registry, keyed by workspace
  // and held-secret token. Switching away and back remounts with an empty
  // queue and ids restarting at 1, but still sees the pending store here.
  // The snapshot carries the pending-speaker claim too, so the claim moving
  // between panes re-renders even though the pending entry is unchanged.
  const pendingSecretSnapshot = useSyncExternalStore(secretStoreRegistry.subscribe, () => {
    const pending = secretStoreRegistry.current(secretWorkspaceKey)
    return pending ? `${pending.token}:${secretStoreRegistry.pendingSpeaker(pending, composerInstanceId)}:${secretStoreRegistry.blockedSpeaker(pending, composerInstanceId)}` : ''
  })
  const pendingSecretStore = pendingSecretSnapshot ? secretStoreRegistry.current(secretWorkspaceKey) : null
  const externalSecretStore = pendingSecretStore && pendingSecretStore.ownerId !== composerInstanceId ? pendingSecretStore : null
  const pendingSecretSpeaker = secretStoreRegistry.pendingSpeaker(externalSecretStore, composerInstanceId)
  useEffect(() => secretStoreRegistry.mount(secretWorkspaceKey, composerInstanceId), [secretWorkspaceKey, composerInstanceId])
  const setSecretQueue = (next: HeldSecret[]) => { secretCatchRef.current = next; setSecretQueueState(next) }
  const secretCatch = secretQueue[0] ?? null
  // A name form blocked by another pane's store registers for the wait-line
  // claim. Cancelling back to detection or leaving releases it, so the next
  // blocked form speaks the line instead of every form speaking it at once.
  const blockedSecretForm = externalSecretStore && secretCatch?.phase === 'name' ? externalSecretStore : null
  useEffect(() => blockedSecretForm ? secretStoreRegistry.mountBlockedForm(blockedSecretForm, composerInstanceId) : undefined, [blockedSecretForm, composerInstanceId])
  const speakStoreBlocked = secretStoreRegistry.blockedSpeaker(externalSecretStore, composerInstanceId)
  // Deleting a failed key drops its head: the workspace pin goes with it, so
  // the next held key targets the draft as it stands now.
  useEffect(() => {
    if (pinnedSecretWorkspace && secretCatch?.phase !== 'name') setPinnedSecretWorkspace(null)
  }, [pinnedSecretWorkspace, secretCatch?.phase])
  const setHeadPhase = (phase: HeldSecret['phase']) => {
    if (secretStoringRef.current !== null) return
    if (phase === 'detected') setPinnedSecretWorkspace(null)
    const queue = secretCatchRef.current
    if (queue.length) setSecretQueue([{ ...queue[0]!, phase }, ...queue.slice(1)])
  }
  const setSecretStoring = (secretId: number, storing: boolean, target?: { name: string; file: string }) => {
    if (storing) {
      const begun = beginHeldSecretStore(secretCatchRef.current, secretStoringRef.current, secretId)
      if (begun === null || !secretWorkspaceKey || !target) return false
      const pending = secretStoreRegistry.begin({ workspaceKey: secretWorkspaceKey, secretId, ownerId: composerInstanceId, name: target.name, file: target.file })
      if (!pending) return false
      secretStoringRef.current = begun
      secretStoreTokenRef.current = pending.token
      setPinnedSecretWorkspace(secretWorkspace)
      return true
    }
    const settled = settleHeldSecretStore(secretCatchRef.current, secretStoringRef.current, secretId, false)
    if (!settled.accepted) return false
    secretStoringRef.current = settled.storingId
    secretStoreRegistry.settle(secretStoreTokenRef.current)
    secretStoreTokenRef.current = null
    return true
  }
  const secretStoreFailed = (secretId: number, line: string) => {
    const queue = secretCatchRef.current
    if (secretStoringRef.current !== secretId || queue[0]?.id !== secretId || queue[0].phase !== 'name') return false
    const pending = secretStoreRegistry.current(secretWorkspaceKey)
    if (!pending || pending.token !== secretStoreTokenRef.current) return false
    // Still mounted: the form shows and speaks the failure. Gone: it lands
    // on a toast, and the registry settles so a returned composer can retry.
    if (secretStoreRegistry.ownerMounted(pending)) return true
    secretStoreRegistry.settle(pending.token)
    secretStoreTokenRef.current = null
    toast.error(line)
    return false
  }
  // A large paste attached as a text file (`composer/largePaste.ts`): its `@pastedN` chip stands in the draft; the notice
  // stays until the person keeps the file or puts the text back inline. A cancelled hash keeps a late upload from re-attaching.
  type Notice = { paste: LargePaste; name: string; hash: string; edit: PasteTokenEdit }
  const [pasteNotices, setPasteNotices] = useState<Notice[]>([])
  // Spoken paste results wait for this exact composer: drafts by pane plus draft
  // key, threads by machine plus thread. A confirmed move names the continued
  // thread, so this composer and the one that opens there share the queue.
  const pasteCarry = props.thread ? draftCarryTarget(props.thread) : null
  const pasteIdentity = pasteSpokenIdentity({
    paneId: pane.id,
    draftKey: input.draftKey,
    threadId: pasteCarry?.threadId ?? props.currentThreadId,
    machineId: pasteCarry?.machineId ?? props.thread?.machineId ?? getPane(pane.id)?.machineId,
  })
  const dismissPaste = (hash: string) => setPasteNotices(list => list.filter(n => n.hash !== hash))
  const cancelledPastes = useRef(new Set<string>())
  // Keep file pressed while its upload still runs: the kept line waits for the upload,
  // so a failure restores the text inline with no kept result to reverse.
  const keptPastes = useRef(new Set<string>())
  const textNow = useRef(text)
  const submitLatest = useRef<() => Promise<void>>(async () => {})
  const chatHidden = useChatHidden()
  const [steerHeld, setSteerHeld] = useState(false)
  // The delivery mode picked from the composer's Queue/Steer menu (#249): it persists while this composer stays open, so
  // Enter and the button follow it until the person changes it. A held modifier still overrides it for one send. A new
  // draft (another thread's composer) starts from Queue again.
  const [deliveryMode, setDeliveryMode] = useState<'queue' | 'steer'>('queue')
  useEffect(() => { setDeliveryMode('queue') }, [props.draftKey])
  const [changingModel, setChangingModel] = useState(false)
  // Modes this agent definitively refused (#337), re-read each time the mode menu opens.
  const [modeRefusals, setModeRefusals] = useState<import('../../../packages/koko-client/src/types.ts').PickerRefusals>({})
  const refreshModeRefusals = useCallback(() => {
    if (!props.loadPickerRefusals || !props.provider) return
    void props.loadPickerRefusals(props.provider).then(setModeRefusals)
  }, [props.loadPickerRefusals, props.provider])
  // The effort keys step through the picker's range (`composer/effortStep.ts`),
  // refused steps included, so the refusal memory loads with the composer
  // instead of waiting for a picker to open. Keyed by provider identity:
  // the loader prop is a fresh closure on every render.
  const loadRefusalsRef = useRef(props.loadPickerRefusals)
  loadRefusalsRef.current = props.loadPickerRefusals
  const refusalsKey = props.provider ? `${props.currentThreadId ?? props.draftKey}:${props.provider.kind}:${props.provider.instance}` : null
  useEffect(() => {
    if (!refusalsKey || !props.provider || !loadRefusalsRef.current) return
    let live = true
    void loadRefusalsRef.current(props.provider).then((refusals) => { if (live) setModeRefusals(refusals) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refusalsKey])
  const currentQueue = () => props.currentThreadId ? getData(pane.id).queued[props.currentThreadId] : undefined
  const [recall, setRecall] = useState<RecallState & { history?: HistoryPrompt[]; savedAttachments?: Attachment[] }>(idleRecall)
  // A remembered queued edit (#1153) restores with its draft: the banner and
  // save-in-place behavior return before the queue loads, and the validation
  // effect below settles it once the rows arrive. Restoring touches neither
  // focus nor scroll; the saved text is already the composer's text.
  const [editingQueued, setEditingQueuedState] = useState<QueuedEditRef | null>(() =>
    props.currentThreadId && saved?.queuedEdit ? saved.queuedEdit : null)
  const [stashOpen, setStashOpen] = useState(false)
  const editingQueuedRef = useRef(editingQueued)
  editingQueuedRef.current = editingQueued
  // Ending the edit, however it ends, releases the daemon hold on the row
  // (`composer/store.ts`); unmounting this composer does not, so switching
  // threads keeps the row from dispatching while the edit is still open.
  const setEditingQueued = (next: QueuedEditRef | null) => {
    const previous = editingQueuedRef.current
    if (previous && previous.id !== next?.id && props.currentThreadId) {
      releaseQueuedEditHold(props.currentThreadId, previous.id)
    }
    editingQueuedRef.current = next
    setEditingQueuedState(next)
  }
  const composerMounted = useRef(true)
  useEffect(() => {
    composerMounted.current = true
    return () => { composerMounted.current = false }
  }, [])
  const stashEntries = useStashes()
  const stashChord = useCommandChord('stash-draft')
  const steerChord = useCommandChord('steer-or-send-and-advance')
  // Single-row started chat (#292): the footer stands down while the draft
  // fits on one line (`composer/singleRow.ts`). A failed-turn action can
  // still ask for the model picker while the footer is down: pin the footer
  // back on screen, then open the picker once it registers. Closing the
  // picker unpins, so the composer settles back to one row.
  const [footerPinned, setFooterPinned] = useState(false)
  const singleRowHeld = useRef(false)
  const modelPickerOpen = useRef<(() => void) | null>(null)
  const openModelPickerWhenReady = useRef(false)
  const registerModelPicker = useCallback((open: () => void) => {
    modelPickerOpen.current = open
    if (openModelPickerWhenReady.current) {
      openModelPickerWhenReady.current = false
      queueMicrotask(open)
    }
    return () => { if (modelPickerOpen.current === open) modelPickerOpen.current = null }
  }, [])
  useEffect(() => {
    if (!props.currentThreadId) return
    return registerThreadModelPicker(props.currentThreadId, () => {
      if (modelPickerOpen.current) modelPickerOpen.current()
      else {
        openModelPickerWhenReady.current = true
        setFooterPinned(true)
        // A picker that cannot register (nothing to pick) must not pin the footer forever.
        setTimeout(() => {
          if (openModelPickerWhenReady.current) { openModelPickerWhenReady.current = false; setFooterPinned(false) }
        }, 1000)
      }
    })
  }, [props.currentThreadId])
  const editor = useRef<PublicInstance | null>(null)
  // Visual lines in the editor, from its laid-out height. The footer stands
  // down at one line and returns when the draft wraps or gains a newline.
  const [editorLines, setEditorLines] = useState(1)
  useEffect(() => {
    const id = editor.current?.id
    if (id == null) return
    return observeElementBounds(renderer, { id }, (event) => {
      if (!event.rect) return
      const lines = Math.max(1, Math.round(event.rect.height / LINE_HEIGHT))
      setEditorLines((old) => (old === lines ? old : lines))
    })
  }, [renderer])
  const tokenEditor = useRef<TokenTextareaHandle>(null)
  const card = useRef<PublicInstance | null>(null)
  // The completion list is as wide as the card. A layout observer feeds it: a synchronous bounds read returns nothing off macOS.
  const [cardWidth, setCardWidth] = useState<number | null>(null)
  // A thread dragged from the sidebar lands here as a mention (`composer/threadDrop.ts`).
  const threadDropHover = useComposerDropHover(props.draftKey)
  const dropThreadRef = useRef<(threadId: string) => void>(() => {})
  useEffect(() => {
    const id = card.current?.id
    if (id == null) return
    const stop = observeElementBounds(renderer, { id }, (event) => {
      if (!event.rect) return
      setCardWidth((old) => (old !== null && Math.abs(old - event.rect!.width) < 0.5 ? old : event.rect!.width))
      if (!props.readOnly) registerComposerDrop(props.draftKey, event.rect, (threadId) => dropThreadRef.current(threadId))
    })
    return () => {
      stop()
      unregisterComposerDrop(props.draftKey)
    }
  }, [renderer, props.draftKey, props.readOnly])
  const [selection, setSelection] = useState<InputSelection>({ start: text.length, end: text.length, reversed: false, composing: false })
  // The right-click edit menu (#177), captured at click time in source offsets, chips included.
  const [editMenu, setEditMenu] = useState<{ x: number; y: number; value: string; start: number; end: number; composing: boolean } | null>(null)
  const readSelection = () => {
    if (!tokenEditor.current) return
    const next = tokenEditor.current.selection()
    setSelection(old => old.start === next.start && old.end === next.end && old.composing === next.composing && old.reversed === next.reversed ? old : next)
    return next
  }
  const edit = (start: number, end: number, replacement: string, added?: readonly TokenReference[]) => {
    if (!editor.current || props.readOnly) return false
    try {
      if (!tokenEditor.current?.edit(start, end, replacement, added)) return false
      readSelection()
      focusEditor()
      return true
    } catch (e) { setError(problemLine(e, { action: 'edit your message' })); return false }
  }
  const lastModelRefresh = useRef(0)
  const approvalDigit = useRef<string | null>(null)
  const steering = !!running && !props.chatOnly && effectiveSteer(deliveryMode, steerHeld, !!props.canSteer)
  // Holding the primary modifier previews steering only while the recorded chord still is that modifier plus Enter (#35).
  const previewSteer = running && !props.chatOnly && props.canSteer && deliveryMode === 'queue' && !chatHidden && !pane.frozen && !!steerChord?.mod && steerChord.key === 'enter' && !steerChord.ctrl && !steerChord.alt && !steerChord.shift
  useEffect(() => {
    if (!previewSteer) { setSteerHeld(false); return }
    return observePrimaryModifier(setSteerHeld) ?? addWindowKeyHandler(e => { setSteerHeld(isPrimaryNotAltGr(e.modifiers)) })
  }, [previewSteer])

  useEffect(() => {
    // A caught key is never written to a draft: the text stays out of storage until the person chooses.
    if (secretCatch) return
    // Clearing the draft whole forgets the remembered queued edit with it
    // (#1153): words typed after the clear are a new draft, never the edit.
    if (editingQueued && !text.trim() && !attachments.length && !quotes.length) {
      setEditingQueued(null)
      setFeedback('Queued edit cleared, the follow-up is unchanged')
      drafts.keep(props.draftKey, text, attachments, quotes)
      return
    }
    drafts.keep(props.draftKey, text, attachments, quotes, editingQueued ?? undefined)
  }, [text, attachments, quotes, props.draftKey, !!secretCatch, editingQueued])

  // Borrowed attachments pin their original upload on its machine (#1877),
  // renewed whenever the draft holding them loads or changes. Removing one
  // or clearing the draft only drops the reference; the pin lease expiring
  // is what lets reclaim collect a file nothing else uses. The set counts as
  // pinned only once every machine answers, and the effect reruns when a
  // machine reconnects or the local daemon returns, so a pin that failed
  // while a machine was away lands then instead of never.
  const pinnedBorrowed = useRef(new BorrowedPins())
  useEffect(() => {
    const borrowed = attachments.filter((a) => a.borrowed)
    const key = borrowed.map((a) => `${a.machine ?? ''}:${a.asset ?? a.id}`).sort().join(',')
    if (!key) return
    const byMachine = new Map<string, string[]>()
    for (const a of borrowed) byMachine.set(a.machine ?? '', [...(byMachine.get(a.machine ?? '') ?? []), a.asset ?? a.id])
    void pinnedBorrowed.current.ensure(key, async () => {
      const results = await Promise.all([...byMachine].map(([machine, ids]) => pinBorrowedAssets(ids, props.currentThreadId, machine || undefined)))
      return results.every(Boolean)
    })
  }, [attachments, props.currentThreadId, connected, machines])

  // The pasted file left (removed, or the message sent): its notice goes with it.
  useEffect(() => {
    setPasteNotices(list => {
      const live = list.filter(n => attachments.some(a => a.hash === n.hash) || pendingUploads.current.has(n.hash))
      return live.length === list.length ? list : live
    })
  }, [attachments])

  // Held keys track the text: one that was deleted or edited into something else drops alone, the rest stay
  // held at their new ranges. A storing head stays pinned even if its raw text
  // is deleted, so its form and failure line remain mounted until it settles.
  useEffect(() => {
    textNow.current = text
    const queue = secretCatchRef.current
    if (!queue.length) return
    const relocated = relocateHeldSecrets(queue.map(entry => entry.match), text)
    const next = relocateHeldSecretQueue(queue, relocated, secretStoringRef.current)
    if (next.length !== queue.length || next.some((entry, index) => entry.match !== queue[index]!.match)) setSecretQueue(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text])

  const keepSecret = (send: boolean) => {
    if (secretStoringRef.current !== null) return
    const queue = secretCatchRef.current
    const current = queue[0]
    if (!current) return
    keptSecrets.add(current.match.value)
    const rest = queue.slice(1)
    setPinnedSecretWorkspace(null)
    setSecretQueue(rest)
    // Keeping one key never releases another: the send waits until the last held key is resolved.
    if (send && !rest.length) setTimeout(() => void submitLatest.current(), 0)
  }
  /** The key is in the file: its run in the text becomes a `$NAME` chip, which is all the agent receives. */
  const secretStored = (secretId: number, stored: StoredSecret) => {
    const queue = secretCatchRef.current
    const current = queue[0]
    const settled = settleHeldSecretStore(queue, secretStoringRef.current, secretId, true)
    // Only the pinned storing head can settle here. A stale completion must
    // not rewrite or remove whatever key is at the head now.
    if (!settled.accepted || !current) return
    const pending = secretStoreRegistry.current(secretWorkspaceKey)
    if (!pending || pending.token !== secretStoreTokenRef.current) return
    const line = `Stored ${stored.name} in ${stored.file}${stored.gitignoreUpdated ? ' and added it to .gitignore' : ''}`
    secretStoreRegistry.settle(pending.token)
    secretStoreTokenRef.current = null
    secretStoringRef.current = settled.storingId
    setPinnedSecretWorkspace(null)
    // The composer that started the store is gone. The key is stored, so the
    // result lands on a toast instead of feedback nobody can see or hear.
    if (!secretStoreRegistry.ownerMounted(pending)) {
      toast.success(line)
      return
    }
    const located = relocateHeldSecrets([current.match], textNow.current)[0]
    setSecretQueue(settled.queue)
    if (located) {
      const match = located
      const source = textNow.current
      const token = `$${stored.name}`
      const reference = completion.addChip(secretMentionPart({ key: stored.name, file: stored.file }), token)
      const lead = match.start > 0 && !/\s/.test(source[match.start - 1]!) ? ' ' : ''
      const trail = /\s/.test(source[match.end] ?? '') ? '' : ' '
      if (!edit(match.start, match.end, `${lead}${token}${trail}`, [reference])) {
        setText(`${source.slice(0, match.start)}${lead}${token}${trail}${source.slice(match.end)}`)
        focusEditor()
      }
    }
    // Even when the raw key was deleted while storing, success still speaks
    // once through this feedback line and the next held key can then open.
    setFeedback(line)
  }

  // Automation: the native file picker cannot be driven, so a test run can name
  // files to attach on mount (`KOKO_GPUIX_ATTACH=/a.png,/b.pdf`).
  useEffect(() => {
    const preset = process.env.KOKO_GPUIX_ATTACH
    if (preset && connected) void addFiles(preset.split(','))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected])

  const surface = useComposerSurface(g, t.glass.composer, t.variant === 'dark', text.length > 0)
  const { legacy } = surface
  const radius = usePaneCompact() ? COMPOSER_RADIUS : LEGACY_RADIUS
  const empty = text.trim().length === 0 && attachments.length === 0 && quotes.length === 0
  const tileNodes = useRef(new Map<string, PublicInstance>())
  useEffect(() => { props.onEmptyChange?.(empty) }, [empty])
  useEffect(() => { setComposerEmpty(props.draftKey, empty); return () => setComposerEmpty(props.draftKey, true) }, [props.draftKey, empty])
  const permissionUnsupported = provider?.kind !== 'cursor' && !!providers.find(p => p.kind === provider?.kind && !p.supported_permission_modes.includes(mode))
  const disabledReason = secretCatch ? secretQueue.length > 1 ? 'Choose what to do with the keys first.' : 'Choose what to do with the key first.' : !connected ? 'Reconnect to send a message.' : props.readOnly ? 'This conversation is read-only.' : props.sendDisabled ? props.sendDisabledReason ?? 'Sending is unavailable.' : permissionUnsupported ? 'Choose a permission mode supported by this agent.' : sending ? 'Sending…' : uploading > 0 ? 'Wait for attachments to finish uploading.' : attachments.some((a) => a.stale) ? 'Re-attach or remove the highlighted file first.' : empty && !props.allowEmptySend ? 'Write a message or attach a file.' : null
  const canSend = !disabledReason

  const focusEditor = () => {
    if (editor.current) renderer.focusElement?.(editor.current.id)
    noteRegionFocus('composer')
  }
  // The composer is an F6 area; only the focused pane's composer accepts.
  const focusEditorRef = useRef(focusEditor)
  focusEditorRef.current = focusEditor
  useEffect(() => registerFocusRegion('composer', {
    focus: () => {
      if (getFocusedPaneId() !== pane.id) return false
      focusEditorRef.current()
      return true
    },
    visible: () => true,
  }), [pane.id])
  const stableFocusEditor = useCallback(() => focusEditorRef.current(), [])
  useEffect(() => props.focusRef?.(stableFocusEditor), [props.focusRef, stableFocusEditor])

  const attachmentRefs = useMemo<AttachmentReference[]>(
    () => attachments.map((a) => ({ token: `@${a.label}`, part: { type: 'attachment', asset_id: a.asset ?? a.id, name: a.name, media_type: a.media_type, size: a.size } })),
    [attachments],
  )
  // The @ list names a pasted image by its number ("Pasted image 1") and shows it as a thumbnail; the upload keeps its own name.
  const attachmentViews = useMemo(() => new Map(attachments.map((a): [string, AttachmentView] => [a.label, attachmentView(a)])), [attachments])
  const addFilesProxy = useRef<() => void>(() => {})
  const runAddFiles = useCallback(() => addFilesProxy.current(), [])
  const threadCommands = useThreadCommands(props.thread ?? null, runAddFiles, stableRequestStop)
  const openDraftSessions = useCallback(() => openSessionScope(props.projectId, props.listsOn?.id), [props.projectId, props.listsOn?.id])
  const commands = useMemo(
    // Menu fork checks the draft like the typed command: attachments or
    // quotes would be stranded in this draft, so refuse before the slash
    // token leaves it and leave the draft untouched.
    () => props.thread ? threadCommands.map((command) => command.name === 'fork' && !command.insert ? {
      ...command,
      canRun: () => {
        const refusal = forkDraftRefusal({ attachments: attachments.length, quotes: quotes.length })
        if (refusal) { toast.warning("Can't fork yet", { description: refusal }); return false }
        return !command.canRun || command.canRun()
      },
    } : command) : [
      { name: 'resume', hint: 'Continue a saved session', icon: G.clock, run: openDraftSessions },
      { name: 'sessions', hint: 'Browse saved sessions', icon: G.clock, run: openDraftSessions },
      { name: 'attach', hint: 'Attach files or images', icon: G.paperclip, run: runAddFiles },
      { name: 'settings', hint: 'Open settings', icon: N.settings, run: () => setNav({ settingsOpen: true }) },
      { name: 'usage', hint: 'Review token usage and cost', icon: N.usage, run: () => goPage('usage') },
    ],
    [props.thread, threadCommands, openDraftSessions, runAddFiles, attachments.length, quotes.length],
  )
  const completion = useCompletion({
    draftKey: props.draftKey,
    text,
    setText,
    caret: selection.reversed ? selection.start : selection.end,
    composing: selection.composing || selection.start !== selection.end,
    edit,
    projectId: props.projectId,
    ...(props.listsOn ? { machine: props.listsOn } : {}),
    provider: provider ?? undefined,
    providers,
    currentThreadId: props.currentThreadId,
    attachments: attachmentRefs,
    attachmentViews,
    commands,
  })
  const completionRef = useRef(completion)
  completionRef.current = completion

  // ---- stash, recall, queued editing (`composer/promptDraft.ts`, `composer/stash.ts`) ----

  /** The draft as a storable prompt: text, chips and attachments. */
  const currentPrompt = (): PromptDraft => ({
    text,
    references: storeReferences(completion.snapshot()),
    attachments: attachments.map((a) => ({ asset_id: a.asset ?? a.id, name: a.name, media_type: a.media_type, size: a.size, label: a.label, ...(a.borrowed ? { borrowed: true } : {}) })),
    images: [],
  })

  /** A restored attachment whose upload is gone gets one re-upload from its local source, else it is flagged stale. */
  const verifyAttachments = async (list: Attachment[]) => {
    for (const a of list) {
      if ((a.machine ?? '') !== uploadTo) continue // the machine-switch effect below uploads it again there
      const assetId = a.asset ?? a.id
      if (await assetExists(assetId, props.currentThreadId, props.uploadMachine)) {
        if (a.media_type.startsWith('image/') && !a.path) {
          const bytes = await assetBytes(assetId, props.currentThreadId, props.uploadMachine)
          if (bytes) setAttachments((current) => current.map((b) => (b.id === a.id && !b.path ? { ...b, path: `data:${a.media_type};base64,${Buffer.from(bytes).toString('base64')}` } : b)))
        }
        continue
      }
      let refreshed = false
      if (a.path) {
        try {
          const info = await uploadAgain(a, props.currentThreadId, props.uploadMachine)
          setAttachments((current) => current.map((b) => (b.id === a.id ? { ...b, asset: info.id, machine: info.uploadedTo ?? b.machine, stale: false } : b)))
          refreshed = true
        } catch { /* flagged below */ }
      }
      if (!refreshed) setAttachments((current) => current.map((b) => (b.id === a.id ? { ...b, stale: true } : b)))
    }
  }

  /** Image bytes a restored prompt carried inline: they upload like a pasted image. */
  const uploadImageSeeds = async (seeds: ImageSeed[]) => {
    for (const seed of seeds) {
      const bytes = seed.kind === 'image' ? Buffer.from(seed.data, 'base64') : await assetBytes(seed.hash, props.currentThreadId, props.uploadMachine)
      if (bytes) await addClipboardImage({ data: new Uint8Array(bytes), mediaType: seed.kind === 'image' ? seed.media_type : seed.mime }, false, seed.label)
      else setError('An image from that prompt could not be read back. Attach it again before sending.')
    }
  }

  /**
   * Loads a prompt into the composer, replacing what is there: text, chips,
   * attachments, inline images. `verify` is the subset whose uploads are
   * checked for expiry; attachments that were already in the draft (kept
   * through a recall browse, or restored exactly at its end) are not
   * re-verified or relabeled.
   */
  const loadPromptDraft = (draft: PromptDraft, restored: Attachment[], verify: Attachment[] = restored) => {
    setText(draft.text)
    textNow.current = draft.text
    attachmentsNow.current = restored
    setAttachments(restored)
    completion.reset()
    completion.restore(draftReferences(draft.references))
    focusEditor()
    if (draft.images.length) void uploadImageSeeds(draft.images)
    if (verify.length) void verifyAttachments(verify)
  }

  const seedAttachments = (seeds: AttachmentSeed[]): Attachment[] =>
    seeds.map((s) => ({ id: s.asset_id, asset: s.asset_id, name: s.name, media_type: s.media_type, size: s.size, label: s.label, path: '', machine: uploadTo, ...(s.borrowed ? { borrowed: true } : {}) }))

  /** Copies a shareable prompt link for the draft text (#45). The link only prefills a draft; it never sends. Attachments and quotes stay out of the link, and the feedback says so. */
  const copyPromptLink = () => {
    if (secretCatchRef.current.length) { setFeedback(secretCatchRef.current.length > 1 ? 'Choose what to do with the keys first' : 'Choose what to do with the key first'); return }
    if (!text.trim()) { setFeedback('Write a prompt first'); return }
    void writeClipboardText(promptLinkHref({ text })).then(() => {
      const notes = [
        ...(text.length > PROMPT_LINK_MAX ? ['the prompt was cut to fit the link'] : []),
        ...(attachments.length || quotes.length ? ['attachments and quotes are not in the link'] : []),
      ]
      setFeedback(notes.length ? `Prompt link copied, ${notes.join(', ')}` : 'Prompt link copied')
    }).catch(() => setFeedback('Could not copy the prompt link'))
  }

  /** Stashes the current draft and clears the composer. False when there is nothing to stash or the stash is full. */
  const stashCurrent = (): boolean => {
    // A held key is never written anywhere, the stash included, until the person chooses.
    if (secretCatchRef.current.length) { setFeedback(secretCatchRef.current.length > 1 ? 'Choose what to do with the keys first' : 'Choose what to do with the key first'); return false }
    if (empty) { setFeedback('Nothing to stash yet'); return false }
    if (uploading > 0) { setFeedback('Wait for attachments to finish uploading, then stash'); return false }
    if (quotes.some(quote => quote.side)) { setFeedback('Remove the side chat before stashing this prompt.'); return false }
    const entry: StashEntry = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      text,
      attachments: attachments.map((a) => ({ id: a.id, name: a.name, media_type: a.media_type, size: a.size, label: a.label, path: a.path, hash: a.hash, machine: a.machine, asset: a.asset, ...(a.borrowed ? { borrowed: true } : {}) })),
      references: storeReferences(completion.snapshot()),
      ...(quotes.length ? { quotes } : {}),
      ...(props.currentThreadId ? { threadId: props.currentThreadId } : {}),
      machine: uploadTo,
    }
    if (!stashes.add(entry)) { setError('The stash is full (100 prompts). Restore or delete one, then stash again.'); return false }
    setRecall(idleRecall())
    setEditingQueued(null)
    setText('')
    textNow.current = ''
    setAttachments([])
    // The chips ride the stash entry; leaving them here would strand them
    // on the next draft and lose them on a restore elsewhere.
    quotesNow.current = []
    setQuotes([])
    completion.reset()
    drafts.drop(props.draftKey)
    setFeedback('Prompt stashed')
    focusEditor()
    return true
  }

  /** Restores a stash entry (it leaves the stash). A draft in the way is stashed first, so nothing is lost. */
  const restoreStash = (entry: StashEntry) => {
    if (props.readOnly) return
    // A quote tied to another conversation stays in the stash with its
    // prompt; dropping the chip to restore the rest would lose it silently.
    if (entry.quotes?.some((quote) => !fitsDraft(quote))) {
      setFeedback('That prompt has a quote for another conversation. Restore it there.')
      return
    }
    if (!empty && !stashCurrent()) return
    stashes.remove(entry.id)
    setStashOpen(false)
    setEditingQueued(null)
    quotesNow.current = entry.quotes ?? []
    setQuotes(entry.quotes ?? [])
    loadPromptDraft(
      { text: entry.text, references: entry.references, attachments: [], images: [] },
      entry.attachments.map((a) => ({ ...a, machine: a.machine ?? entry.machine })),
    )
    setFeedback('Stashed prompt restored')
  }

  /**
   * ↑/↓ recall: shows the history entry, or the draft browsing started from.
   * Browsing can start with attachments and no text: those attachments stay
   * attached beside the recalled prompt (relabeled only where a label would
   * collide with the recalled prompt's own) instead of being stripped, and
   * walking past the newest entry restores the starting draft exactly, text
   * and attachments together. ↑ on the oldest entry is consumed without
   * moving the caret.
   */
  const recallStep = (direction: 'up' | 'down'): boolean => {
    const threadId = props.currentThreadId
    if (!threadId || props.readOnly || secretCatchRef.current.length || editingQueuedRef.current) return false
    // Freeze the history for one walk. Streaming blocks and pending sends can change between arrow presses.
    let history = recall.history
    const starting = !history
    if (!history) {
      if (direction === 'down' || text.trim()) return false
      const { open } = pane.get()
      const pending = pendingFor(threadId).filter((p) => p.state !== 'failed').map((p) => ({ id: p.id, parts: p.message.parts }))
      history = recallHistory(open.thread?.id === threadId ? open.blocks : [], pending)
    }
    const savedAttachments = starting ? attachments : recall.savedAttachments ?? []
    const step = direction === 'up' ? recallUp(recall, history, recall.saved ?? currentPrompt()) : recallDown(recall, history)
    if (step.kind === 'none') return false
    if (step.kind === 'stay') return true
    if (step.kind === 'restore') {
      setRecall(step.state)
      loadPromptDraft(step.draft, savedAttachments, [])
      return true
    }
    setRecall({ ...step.state, history, savedAttachments })
    const recalled = seedAttachments(step.draft.attachments)
    const taken = new Set(recalled.map((a) => a.label))
    const kept = savedAttachments.map((a) => {
      if (!taken.has(a.label)) { taken.add(a.label); return a }
      const label = a.label.startsWith('pasted') ? nextPastedLabel(taken) : nextAttachmentLabel(a.media_type, taken)
      taken.add(label)
      return { ...a, label }
    })
    loadPromptDraft(step.draft, [...recalled, ...kept], recalled)
    return true
  }

  /**
   * Loads a queued follow-up for editing; submitting saves it back in place
   * (`queue.update`). The daemon hold is confirmed first, so the row cannot
   * dispatch half-edited, including after switching threads; an older
   * daemon without the hold opens the edit unlocked, as before.
   */
  const startingQueuedEdit = useRef(false)
  const editQueuedItem = (item: QueuedMessage) => {
    if (props.readOnly || startingQueuedEdit.current) return
    // Already editing this row (including a remembered edit restored after a
    // restart): Edit again must not reload the queued copy over the saved text.
    if (editingQueuedRef.current?.id === item.id) {
      setFeedback('Already editing this follow-up: Enter saves it in place, Esc cancels')
      focusEditor()
      return
    }
    const threadId = props.currentThreadId
    if (!threadId) return
    startingQueuedEdit.current = true
    const draftToken = drafts.token(props.draftKey)
    void (async () => {
      try {
        await holdQueuedEdit(threadId, item.id, queuedEditRef(item).fingerprint)
      } catch (e) {
        // The row is already sending, removed, or unreachable: no edit opens
        // unheld, and the tray re-reads so it shows the row as it stands.
        releaseQueuedEditHold(threadId, item.id)
        void loadQueue(threadId)
        if (composerMounted.current) setError(problemLine(e, { action: 'edit the queued follow-up' }))
        return
      } finally {
        startingQueuedEdit.current = false
      }
      if (!composerMounted.current) {
        // Left before the hold landed and no draft remembers this edit yet:
        // release it instead of wedging the queue on an edit nobody opened.
        releaseQueuedEditHold(threadId, item.id)
        return
      }
      if (drafts.token(props.draftKey) !== draftToken) {
        // Words typed while the hold landed are a newer draft; stashing the
        // stale copy would lose them, so the edit waits for another click.
        releaseQueuedEditHold(threadId, item.id)
        setFeedback('Draft changed, edit the follow-up again')
        return
      }
      if (!empty && !stashCurrent()) {
        releaseQueuedEditHold(threadId, item.id)
        return
      }
      const draft = partsToDraft(item.message.parts)
      setEditingQueued(queuedEditRef(item))
      setRecall(idleRecall())
      loadPromptDraft(draft, seedAttachments(draft.attachments))
      setFeedback('Editing queued follow-up: Enter saves it in place, Esc cancels')
    })()
  }
  // A remembered edit restored after a restart (or a remount) takes the hold
  // again; the row stays held while the edit is open, wherever the person
  // goes in the window. A failure here keeps retrying behind the scenes and
  // the validation below still converts a gone or changed row to a draft.
  useEffect(() => {
    if (!props.currentThreadId || !editingQueued) return
    void holdQueuedEdit(props.currentThreadId, editingQueued.id, editingQueued.fingerprint).catch(() => {})
  }, [props.currentThreadId, editingQueued])
  // The tray holds merges touching the row being edited; removal stays
  // available, and cancelling (or the row sending or merging away) clears
  // the edit lock so later queued messages proceed in order.
  const queuedRows = useComposer((d) => (props.currentThreadId ? d.queued[props.currentThreadId] : undefined))
  useEffect(() => {
    if (!props.currentThreadId) return
    setQueuedEditing(props.currentThreadId, editingQueued?.id ?? null)
    return () => setQueuedEditing(props.currentThreadId!, null)
  }, [props.currentThreadId, editingQueued])
  useEffect(() => {
    // While a save is in flight the row's parts are becoming the edited text;
    // that change is this edit landing, not a change elsewhere.
    if (!editingQueued || !queuedRows || sending) return
    const state = queuedEditState(editingQueued, queuedRows)
    if (state === 'gone') {
      setEditingQueued(null)
      setFeedback('That follow-up left the queue, your text stays here as a draft')
    } else if (state === 'changed') {
      setEditingQueued(null)
      setFeedback('That follow-up changed elsewhere, your text stays here as a draft')
    }
  }, [editingQueued, queuedRows, sending])
  const editQueuedLatest = useRef(editQueuedItem)
  editQueuedLatest.current = editQueuedItem
  useEffect(() => onComposerEditQueued(props.draftKey, (item) => editQueuedLatest.current(item)), [props.draftKey])

  /** Loads a rewound earlier message for editing; sending it starts a new turn from there. */
  const editFromHere = (draft: EditFromHereDraft) => {
    if (props.readOnly) return
    if (!empty && !stashCurrent()) return
    const prompt = partsToDraft(draft.parts)
    setEditingQueued(null)
    setRecall(idleRecall())
    loadPromptDraft(prompt, seedAttachments(prompt.attachments))
    setFeedback(draft.outcome)
  }
  const editFromHereLatest = useRef(editFromHere)
  editFromHereLatest.current = editFromHere
  useEffect(() => onComposerEditFromHere(props.draftKey, (draft) => editFromHereLatest.current(draft)), [props.draftKey])

  /** Send oldest queued: the oldest queued follow-up goes now, steered into the running turn. */
  const sendOldestQueued = () => {
    const oldest = currentQueue()?.[0]
    if (!oldest || !props.currentThreadId) { setFeedback('No queued follow-up to send'); return }
    void steerQueued(props.currentThreadId, oldest).catch((e) => setError(problemLine(e, { action: 'send the queued follow-up now' })))
  }

  // Scope approval shortcuts strictly to this editor. Native events cannot
  // prevent text insertion, so consume only the exact digit below.
  useEffect(() => addWindowKeyHandler((e) => {
    const m = e.modifiers
    if (m?.cmd || m?.alt || m?.ctrl || m?.shift) return false
    if (!empty || sending || !props.currentThreadId || !/^([1-9]|escape|up|down)$/.test(e.key ?? '')) return false
    const approval = pane.get().open.pendingApprovals[0]
    if (!approval) return false
    // Last: off macOS the focus query waits on the UI thread, and this runs for every key typed anywhere.
    if (pane.frozen || !editor.current || renderer.getFocusedElementId?.() !== editor.current.id) return false
    // A summoned card (sign-in, permission) routes its own keys; the password prompt registers none, so typing stays typing.
    const custom = approval.thread_id === props.currentThreadId ? cardKeyHandler(approval.id) : undefined
    if (!custom && !isRowCard(approval)) return false
    const route = (key: string) => custom ? custom(key) : handleCardKey(approval, props.currentThreadId!, key)
    // Return is never taken from the composer, so a stray Enter cannot approve anything; ↑ ↓ hand the keyboard to the card.
    if (e.key === 'up' || e.key === 'down') { focusCard(); return route(e.key) }
    keyboardAnswer()
    if (!route(e.key!)) {
      // An Escape the card did not claim stops the running turn (#735), exactly
      // like the stop control; an open overlay owns the press instead. The
      // composer's own claims (menu, selection, find) already took theirs in
      // the card handler before this window handler saw the press.
      if (e.key !== 'escape' || !running || props.starting || !props.onStop || props.readOnly || kitOverlayOpen() || pickerMenuOpen() || navMenuOpen() || navDialogOpen() || fullscreenLayerOpen() || getNav().paletteOpen || getNav().settingsOpen) return false
      requestStopRef.current()
      return true
    }
    if (!/^[1-9]$/.test(e.key!)) return true
    approvalDigit.current = e.key!
    // GPUIX 0.10 delivers events asynchronously and cannot prevent native text
    // insertion. Remove only the exact consumed digit, never subsequent typing.
    setTimeout(() => {
      setText((value) => value === e.key ? '' : value)
      approvalDigit.current = null
    }, 0)
    return true
  }), [renderer, empty, sending, props.currentThreadId, running, props.starting, props.onStop, props.readOnly])

  // A card waiting for a pause (`requests/typingGuard.ts`) opens at once on Esc in the composer; a password or secret never does.
  useEffect(() => addWindowKeyHandler((e) => {
    const m = e.modifiers
    if (e.key !== 'escape' || m?.cmd || m?.alt || m?.ctrl || m?.shift) return false
    // An open `@ $ /` menu takes Esc first: it closes the menu, not the composer.
    if (completionRef.current.open || pane.frozen || secretCatchRef.current.length || kitOverlayOpen() || !editor.current || renderer.getFocusedElementId?.() !== editor.current.id) return false
    const approval = pane.get().open.pendingApprovals[0]
    if (approval) return approval.thread_id === props.currentThreadId && openHeldCard(approval)
    const id = scheduleHoldId(pane.id, props.currentThreadId ?? '')
    if (!isCardHeld(id)) return false
    releaseCard(id)
    return true
  }), [renderer, pane.frozen, props.currentThreadId])

  /** The attachment half of a paste: files and images attach; false when the clipboard holds text (or nothing) instead. */
  const pasteAttachments = (): boolean => {
    try {
      const payload = clipboardAttachments(renderer)
      // An image with no bytes (the re-read in `clipboardAttachments` already
      // failed) is refused here, while the clipboard still holds the moment:
      // nothing attaches and the paste is consumed, like a valid image paste.
      if (payload.emptyImage) { setError(EMPTY_IMAGE_NOTICE); return true }
      if (!payload.paths.length && !payload.image) return false
      if (payload.paths.length) void addFiles(payload.paths, true)
      else void addClipboardImage(payload.image!, true)
      return true
    } catch (error) { setError(problemLine(error, { action: 'paste' })); return false }
  }
  const pasteAttachmentsRef = useRef(pasteAttachments)
  pasteAttachmentsRef.current = pasteAttachments
  /** The text half of a paste: both clipboard flavors are read, and links the plain text shows come back as
   * Markdown when the HTML flavor agrees with it (`composer/pasteRich.ts`); otherwise the plain text lands as
   * it always did. With Shift (`inline`) the plain text lands as-is and stays inline however large it is,
   * instead of attaching as a file. The insert goes through `edit`, so the secret scan, large-paste
   * handling, and thread-link chips in `onChange` run exactly as for a native paste. */
  const pasteText = (at: { start: number; end: number }, inline = false) => {
    const before = textNow.current
    pastePending.current = true
    void readClipboardPaste().then(({ text, html }) => {
      const insert = inline ? text : restorePastedLinks(text, html) ?? text
      if (!insert) { pastePending.current = false; return }
      // Typing while the clipboard was read moves the target: land at the caret as it stands now.
      const target = textNow.current === before ? at : (tokenEditor.current?.selection() ?? { start: textNow.current.length, end: textNow.current.length })
      pasteInlinePending.current = inline
      if (!edit(target.start, target.end, insert)) { pastePending.current = false; pasteInlinePending.current = false }
    }, (error) => { pastePending.current = false; setError(problemLine(error, { action: 'paste' })) })
  }
  const pasteTextRef = useRef(pasteText)
  pasteTextRef.current = pasteText
  // Edit menu rows act through the same paths as their chords: copy and cut take the chip-aware
  // source text, paste takes the attachment, rich-link, secret, and large-paste intake above.
  // Paste stays enabled without a clipboard probe, since files and images paste too.
  const openEditMenu = (e: { isRightClick?: boolean; button?: number; x?: number; y?: number; stopPropagation?: () => void }) => {
    if (!claimEditClick(e)) return
    const sel = tokenEditor.current?.selection()
    const value = textNow.current
    const start = Math.min(sel?.start ?? value.length, sel?.end ?? value.length)
    const end = Math.max(sel?.start ?? value.length, sel?.end ?? value.length)
    setEditMenu({ x: e.x ?? 0, y: e.y ?? 0, value, start, end, composing: !!sel?.composing })
  }
  const actEditMenu = (action: EditAction) => {
    const menu = editMenu
    setEditMenu(null)
    if (!menu) return
    focusEditor()
    if (action === 'select-all') { tokenEditor.current?.select(0, textNow.current.length); readSelection(); return }
    if (action === 'paste') {
      if (pasteAttachments()) return
      const at = textNow.current === menu.value ? menu : (tokenEditor.current?.selection() ?? { start: textNow.current.length, end: textNow.current.length })
      pasteText({ start: at.start, end: at.end })
      return
    }
    if (textNow.current !== menu.value || menu.end <= menu.start) return
    const selected = menu.value.slice(menu.start, menu.end)
    const finish = () => { if (action === 'cut' && textNow.current === menu.value) edit(menu.start, menu.end, '') }
    if (process.platform === 'darwin') {
      try { writeClipboardTextSync(selected) } catch { setError('Unable to copy. Try the keyboard shortcut again.'); return }
      finish()
    } else {
      void writeClipboardText(selected).then(finish, () => setError('Unable to copy. Try the keyboard shortcut again.'))
    }
  }

  // Stray typing and paste (#255): with focus on a non-editable surface (the transcript, the sidebar), printable
  // typing and the paste chord land here instead of going nowhere. The guard snapshot (`composer/strayTyping.ts`)
  // stands the redirect down for every surface that owns the keyboard; the focus query runs last, since off macOS
  // it waits on the UI thread and this handler sees every key typed anywhere.
  useEffect(() => addWindowKeyHandler((e) => {
    const paste = isStrayPaste(e)
    const char = paste ? null : strayChar(e)
    if (!paste && !char) return false
    // Fast path: a counter already knows a keyboard owner is focused (normal typing in the composer
    // included), so the native focus query below runs only for genuine stray candidates.
    if (editableHasFocus() || editorHasFocus() || cardHasFocus()) return false
    // Focus events lag the native focus move by a tick; the focused id does not. A keyboard owner
    // that took focus in the same tick as this keystroke (find opening, a card arriving) stands us down.
    const focusedId = renderer.getFocusedElementId?.()
    if (keyboardOwnerFocused(focusedId)) return false
    const nav = getNav()
    const group = focusedGroup()
    const allowed = strayAllowed({
      readOnly: !!props.readOnly,
      paneFocused: getFocusedPaneId() === hostLeaf(pane.id),
      paneFrozen: pane.frozen,
      chatTabActive: !group || group.group.active === CHAT,
      pageHome: nav.page === 'home',
      settingsOpen: nav.settingsOpen,
      paletteOpen: nav.paletteOpen,
      navOverlayOpen: !!(nav.sessions || nav.archived || nav.handoff || nav.migrate),
      kitOverlayOpen: kitOverlayOpen(),
      dialogOpen: navDialogOpen(),
      menuOpen: navMenuOpen(),
      pickerOpen: pickerMenuOpen(),
      terminalFocused: terminalHasFocus(),
      fileEditorFocused: editorHasFocus(),
      editableFocused: editableHasFocus(),
      cardFocused: cardHasFocus(),
      fullscreenOpen: fullscreenLayerOpen(),
      secretCatch: secretCatchRef.current.length > 0,
      completionOpen: completion.open,
      selectionActive: !!getQuoteSelection() || !!((renderer as { getSelectedText?: () => string | null }).getSelectedText?.() ?? '').trim(),
    }, paste ? 'paste' : 'type')
    if (!allowed) return false
    if (!editor.current || focusedId === editor.current.id) return false
    if (char) {
      const sel = tokenEditor.current?.selection()
      const at = sel ? { start: sel.start, end: sel.end } : { start: textNow.current.length, end: textNow.current.length }
      if (!edit(at.start, at.end, char)) focusEditor()
      return true
    }
    // Paste: focus first so the caret shows where the paste will land, then the composer's own intake. Text goes
    // through `edit`, so the secret scan and large-paste handling in `onChange` run exactly as for a focused paste.
    focusEditor()
    if (pasteAttachmentsRef.current()) return true
    const sel = tokenEditor.current?.selection()
    pasteTextRef.current(sel ? { start: sel.start, end: sel.end } : { start: textNow.current.length, end: textNow.current.length }, !!e.modifiers?.shift)
    return true
  }), [renderer, pane.frozen, pane.id, props.readOnly, completion.open])

  const buildParts = (): ContentPart[] => {
    // Quotes lead the message as attributed text; the user's own words follow.
    const parts = [...quoteParts(quotes), ...completion.buildParts()]
    // Attachments the prompt never mentions keep their place at the end.
    const placed = new Set(parts.flatMap((part) => (part.type === 'attachment' ? [part.asset_id] : [])))
    for (const r of attachmentRefs) if (r.part.type === 'attachment' && !placed.has(r.part.asset_id)) parts.push(r.part)
    return parts
  }

  const submit = async (delivery: 'queue' | 'steer' = deliveryMode, advance = false) => {
    if (!canSend || secretCatchRef.current.length || tokenEditor.current?.selection().composing) return
    // A skill's instructions still on their way into the draft (#857): sending now would leave them out.
    if (completion.insertingSkillText) {
      setFeedback('The skill text is still loading. Send once it is in the draft.')
      return
    }
    // A typed /fork is the local command, never a message to the agent: it
    // runs (or refuses, draft intact) instead of sending.
    if (props.thread && text.trim() === '/fork' && !attachments.length && !quotes.length) {
      const fork = commands.find((command) => command.name === 'fork' && !command.insert)
      if (fork) {
        if (!fork.canRun || fork.canRun()) {
          setText('')
          textNow.current = ''
          drafts.drop(props.draftKey)
          fork.run()
        }
        return
      }
    }
    // A typed /swarm board opens the native Swarm panel without sending a message.
    // Any `/swarm <prompt>` text passes straight through to Antigravity.
    if (props.thread && props.thread.provider.kind === 'antigravity' && parseSwarmBoardCommand(text) && !attachments.length && !quotes.length) {
      setText('')
      textNow.current = ''
      drafts.drop(props.draftKey)
      completion.reset()
      openSwarmPanel(props.thread.id, machineOfThreadId(props.thread.id))
      return
    }
    // A typed /btw asks a helper model beside the running turn; the agent never sees it.
    const aside = props.onAside && !editingQueuedRef.current && !attachments.length && !quotes.length ? parseAside(text) : null
    if (aside !== null && props.onAside) {
      if (!aside) {
        setFeedback('Type a question after /btw.')
        return
      }
      setText('')
      textNow.current = ''
      drafts.drop(props.draftKey)
      completion.reset()
      props.onAside(aside)
      focusEditor()
      return
    }
    if (quotes.some(quote => quote.side && (!fitsDraft(quote) || machineOfThreadId(quote.side.hostId) !== quote.side.machineId))) {
      setError('This side chat belongs to another machine. Remove it before sending.')
      return
    }
    const status = provider ? providers.find((p) => p.kind === provider.kind) : undefined
    if (status && provider?.kind !== 'cursor' && !status.supported_permission_modes.includes(mode)) {
      setError('Choose a supported permission mode for the selected agent before sending.')
      return
    }
    // Editing a queued follow-up: Enter saves it back in place instead of sending a new message.
    const editing = editingQueuedRef.current
    if (editing && props.currentThreadId) {
      const parts = buildParts()
      const sentDraft = { text, attachments, quotes }
      const sentToken = drafts.token(props.draftKey)
      setSending(true)
      setError(null)
      try {
        await updateQueued(props.currentThreadId, { id: editing.id, thread_id: props.currentThreadId, message: { parts } })
        setEditingQueued(null)
        // Clear only the draft that was saved: words typed while it saved are a new draft.
        if (textNow.current === sentDraft.text && attachmentsNow.current.map((a) => a.id).join() === sentDraft.attachments.map((a) => a.id).join() && quotesNow.current.map((q) => q.id).join() === sentDraft.quotes.map((q) => q.id).join()) {
          setText('')
          textNow.current = ''
          setAttachments([])
          setQuotes([])
          completion.reset()
        }
        drafts.drop(props.draftKey, false, sentToken)
        setFeedback('Queued follow-up updated')
      } catch (e) {
        // It already started or was removed: the edit stays here as a normal draft, never a duplicate send.
        setEditingQueued(null)
        const problem = describe(e, { action: 'save the follow-up' })
        setError(`${problem.title}. ${problem.body} Your edited text stays here as a draft.`)
        void loadQueue(props.currentThreadId)
      } finally {
        setSending(false)
      }
      focusEditor()
      return
    }
    // The message leaves the composer on this frame; the send runs behind it. Thread sends show at once as a pending
    // bubble and report a rejection there (`composer/pending.ts`); other callers get the draft back with the error.
    const parts = buildParts(), draft = { text, attachments, quotes }
    const sentToken = drafts.token(props.draftKey)
    rememberSentDraft(parts, { text, attachments, references: completion.snapshot(), quotes })
    // The new chat keeps the prompt where it is until the thread exists; the thread page then carries it off.
    const hold = !!props.launch
    if (hold) markLaunchEnter()
    const snapshot = hold ? snapshotNow() : undefined
    setSending(true)
    setError(null)
    if (!hold) {
      setText('')
      setAttachments([])
      setQuotes([])
      setRecall(idleRecall())
      drafts.drop(props.draftKey)
    }
    focusEditor()
    try {
      // Structured Pal mentions in regular threads run as read-only consultations against a snapshot,
      // even while the primary agent is busy, so send directly instead of queueing.
      const hasPalMentions = !props.chatOnly && extractPalMentions(parts).length > 0
      const resolvedDelivery = hasPalMentions
        ? 'send'
        : running
          ? (!props.chatOnly && delivery === 'steer' && props.canSteer ? 'steer' : 'queue')
          : 'send'
      const sendId = await props.onSend({ parts }, resolvedDelivery, snapshot, advance)
      // A message the person sent, steered or queued: the star prompt's count (`shell/starPrompt.ts`).
      countComposerSend()
      // Only the sent draft is cleared. A draft typed while the send ran (this
      // composer, or the same key after switching away and back) stays whole:
      // its references, attachments and saved copy are not the send's to drop.
      const untouched = hold
        ? textNow.current === draft.text && attachmentsNow.current.map((a) => a.id).join() === draft.attachments.map((a) => a.id).join() && quotesNow.current.map((q) => q.id).join() === draft.quotes.map((q) => q.id).join()
        : !textNow.current && attachmentsNow.current.length === 0 && quotesNow.current.length === 0
      if (untouched) completion.reset()
      if (hold) {
        // The page has usually switched already. No flush here: the send may still be
        // waiting on its create, and the retained draft stays persisted and listed
        // until that dispatch drops it (`DraftComposer` above).
        drafts.drop(props.draftKey, false, sentToken)
        if (untouched) {
          setText('')
          setAttachments([])
          setQuotes([])
        }
      }
      // Send-and-advance (#256): the send is accepted, so move on. A rejected send throws above and stays here.
      // Moving on must never resurrect the sent draft, so its own failure stays out of the send's catch.
      if (advance && props.onAdvance) {
        try {
          const note = await props.onAdvance(sendId)
          if (note) setFeedback(note)
        } catch (e) {
          console.error('[composer] send-and-advance failed to move on:', e)
        }
      }
    } catch (e) {
      // Only into an empty composer: what was typed meanwhile is never overwritten.
      setText((current) => current || draft.text)
      setAttachments((current) => (current.length ? current : draft.attachments))
      setQuotes((current) => (current.length ? current : draft.quotes))
      // Plain words for what went wrong and what to do; the draft is back in the box, so say so.
      const problem = describe(e, { action: 'send your message' })
      const message = `${problem.title}. ${problem.body} Your message is saved.`
      setError(problem.subject === 'branch_switch' && props.checkoutBranch ? { message, branch: props.checkoutBranch } : message)
    } finally {
      setSending(false)
    }
  }
  submitLatest.current = () => submit()
  /** Where the card, the editor and the image tiles are (`launch`); one bounds read each, never per frame. */
  const snapshotNow = (): ComposerSnapshot => {
    const bounds = (node: PublicInstance | null | undefined) => (node ? renderer.getElementBounds?.(node.id) ?? null : null)
    const editorRect = bounds(editor.current)
    const lines = editorRect ? Math.max(1, Math.round(editorRect.height / LINE_HEIGHT)) : 1
    const shown = Math.max(1, text.split('\n').length)
    return {
      card: bounds(card.current),
      editor: editorRect,
      text,
      lines,
      scrolled: lines >= maxRows && shown > lines,
      images: attachments.flatMap((a) => {
        if (!a.media_type.startsWith('image/')) return []
        const rect = bounds(tileNodes.current.get(a.id))
        // The image paints inside the tile's 1 px border.
        return rect ? [{ id: a.id, src: a.path, rect: { x: rect.x + 1, y: rect.y + 1, width: rect.width - 2, height: rect.height - 2 } }] : []
      }),
    }
  }

  // Hand the unsent draft over when this chat is retried under another thread id (`composer/store.ts`):
  // what was typed while the failure showed moves to the retried chat's composer, and this one clears.
  useEffect(() => onComposerDraftTake(props.draftKey, () => {
    const draft = { text: textNow.current, attachments: attachmentsNow.current, references: completion.snapshot(), quotes: quotesNow.current }
    if (!draft.text.trim() && !draft.attachments.length && !draft.quotes.length) return null
    setText('')
    textNow.current = ''
    setAttachments([])
    setQuotes([])
    drafts.drop(props.draftKey)
    return draft
  }), [props.draftKey])

  useEffect(() => onComposerRestore(props.draftKey, (draft) => {
    // A label the draft's own attachments took meanwhile is renumbered, in the restored text too.
    const taken = attachmentsNow.current.map((a) => a.label), renamed = new Map<string, string>()
    const restored = draft.attachments.filter((a) => !attachmentsNow.current.some((b) => b.id === a.id)).map((a) => {
      if (!taken.includes(a.label)) { taken.push(a.label); return a }
      const used = [...taken, ...draft.attachments.map(b => b.label)]
      const label = a.label.startsWith('pasted') ? nextPastedLabel(used) : nextAttachmentLabel(a.media_type, used)
      taken.push(label); renamed.set(a.label, label)
      return { ...a, label }
    })
    const text = renamed.size ? draft.text.replace(/@([A-Za-z]+\d+)\b/g, (token, label: string) => (renamed.has(label) ? `@${renamed.get(label)}` : token)) : draft.text
    setText((current) => (current.trim() ? `${current}\n\n${text}` : text))
    if (restored.length) setAttachments((list) => [...list, ...restored])
    if (draft.quotes?.length) setQuotes((list) => [...list, ...draft.quotes!.filter((quote) => fitsDraft(quote) && !list.some((held) => held.id === quote.id))].slice(0, MAX_QUOTES))
    if (draft.references) completion.restore(draft.references)
    focusEditor()
  }), [props.draftKey])

  // Answers restored from questions that closed without a recorded answer: editable
  // text after whatever is already drafted, lines already present skipped, and the
  // card's attachments back beside it. Focus lands so the user can review and send.
  useEffect(() => onComposerRestoreAnswers(props.draftKey, (lines, returned) => {
    if (props.readOnly) return false
    setText((current) => mergeRestoreText(current, lines))
    // An upload the card already made returns as the same attachment, once.
    const taken = attachmentsNow.current.map((a) => a.label)
    const restored = returned.flatMap((item) => {
      if (!item.asset_id || attachmentsNow.current.some((a) => (a.asset ?? a.id) === item.asset_id)) return []
      const media_type = uploadMediaType(item.name, '')
      const label = nextAttachmentLabel(media_type, taken)
      taken.push(label)
      return [{ id: item.asset_id, asset: item.asset_id, name: item.name, media_type, size: 0, label, path: '', machine: uploadTo }]
    })
    if (restored.length) {
      attachmentsNow.current = [...attachmentsNow.current, ...restored]
      setAttachments(attachmentsNow.current)
      void verifyAttachments(restored)
    }
    // A plain file returns through the picked-file path, which uploads and dedupes it.
    const paths = returned.flatMap((item) => (!item.asset_id && item.path ? [item.path] : []))
    if (paths.length) queueMicrotask(() => void addFilesLatest.current(paths))
    focusEditor()
    return true
  }), [props.draftKey, props.readOnly])

  const insertQuote = (quote: Quote) => {
    if (props.readOnly || !fitsDraft(quote)) return false
    const current = quotesNow.current
    const next = mergeQuote(current, quote)
    if (next === current) {
      if (current.some(item => item.id === quote.id)) setFeedback('This quote is already in the draft.')
      else setFeedback(`At most ${MAX_QUOTES} quotes per message. Remove one to add another.`)
      return false
    }
    quotesNow.current = next
    setQuotes(list => list === current ? next : mergeQuote(list, quote))
    if (quote.truncated && !quote.side) setFeedback('That selection was long, so the quote was truncated.')
    focusEditor()
    return true
  }
  const insertQuoteLatest = useRef(insertQuote)
  insertQuoteLatest.current = insertQuote
  useEffect(() => onComposerInsertQuote(props.draftKey, (quote) => insertQuoteLatest.current(quote)), [props.draftKey])
  // A send requested from outside (the new-chat-from-selection dialog, #290) submits through the ordinary path.
  useEffect(() => onComposerSendRequest(props.draftKey, () => { void submitLatest.current() }), [props.draftKey])

  // An element ⌥-clicked in the Preview or a visual lands here as a chip at the caret (`pick/hub.ts`).
  const insertChip = (part: MentionPart) => {
    if (props.readOnly) return
    const reference = createComposerMentionReference(part, completion.snapshot().mentions)
    const chip = completion.addChip(part, reference.token)
    const source = textNow.current
    const at = tokenEditor.current?.selection().end ?? source.length
    // A caret inside (or directly after) a fenced code block puts the chip outside the block.
    const fenced = chipInsertionEdit(source, at, at, `${reference.token} `)
    if (fenced) {
      if (!edit(fenced.start, fenced.end, fenced.replacement, [chip])) setText(`${source.slice(0, fenced.start)}${fenced.replacement}${source.slice(fenced.end)}`)
      return
    }
    const lead = at > 0 && !/\s/.test(source[at - 1]!) ? ' ' : ''
    const trail = /\s/.test(source[at] ?? '') ? '' : ' '
    // A composer whose tab is behind another has no laid-out editor to edit: the text state takes the chip instead.
    if (!edit(at, at, `${lead}${reference.token}${trail}`, [chip])) setText(`${source.slice(0, at)}${lead}${reference.token}${trail}${source.slice(at)}`)
  }
  const insertChipLatest = useRef(insertChip)
  insertChipLatest.current = insertChip
  useEffect(() => onComposerInsertChip(props.draftKey, part => insertChipLatest.current(part)), [props.draftKey])

  // A new chat's machine changed after its attachments uploaded: they upload again there, or the chat would get only their
  // names. One that fails keeps its error here; the daemon refuses a send that still names it.
  useEffect(() => {
    if (props.readOnly || props.uploadWaits) return
    for (const a of attachments) {
      if ((a.machine ?? '') === uploadTo || movingNow.current.has(a.id)) continue
      const target = uploadTo
      movingNow.current.add(a.id)
      setMoving((ids) => new Set(ids).add(a.id))
      setUploading((n) => n + 1)
      void uploadAgain(a, props.currentThreadId, props.uploadMachine)
        .then((info) => setAttachments((list) => list.map((b) => (b.id === a.id ? { ...b, asset: info.id, machine: info.uploadedTo ?? target, stale: false } : b))))
        .catch((e) => {
          // Its bytes could not be read again: flag it instead of letting the send name a missing upload.
          setAttachments((list) => list.map((b) => (b.id === a.id ? { ...b, stale: true } : b)))
          setError(problemLine(e, { action: `attach ${a.name} again` }))
        })
        .finally(() => {
          movingNow.current.delete(a.id)
          setMoving((ids) => { const next = new Set(ids); next.delete(a.id); return next })
          setUploading((n) => n - 1)
        })
    }
  }, [uploadTo, attachments, props.uploadWaits, props.readOnly])

  const insertAttachments = (labels: string[]) => {
    const source = textNow.current
    const range = tokenEditor.current?.selection()
    const change = attachmentInsertion(source, range?.start ?? source.length, range?.end ?? source.length, labels)
    if (change) edit(change.start, change.end, change.replacement)
  }

  // A fast rejection can arrive before React commits the optimistic insert.
  // Revert the native buffer too, otherwise React sees the original value and skips the write.
  const rollbackAttachment = (label: string) => {
    const change = removalEdit(textNow.current, '@' + label, null)
    if (change && edit(change.start, change.end, change.replacement)) return
    setText(current => withoutAttachment(current, label))
  }

  const addClipboardImage = async (image: ClipboardImage, paste = false, restoredLabel?: string) => {
    // No empty image enters the composer by any path (paste, a restored
    // prompt's inline bytes): it would only fail later, at send time.
    if (!image.data.byteLength) { setError(EMPTY_IMAGE_NOTICE); focusEditor(); return }
    const hash = contentHash(image.data)
    const existing = attachmentsNow.current.find(a => a.hash === hash) ?? pendingUploads.current.get(hash)
    if (existing) {
      if (paste) insertAttachments([existing.label])
      setFeedback(alreadyAttachedText([image.name ?? 'This image']))
      focusEditor()
      return
    }
    const verdict = checkBudget(budgetUsage(occupied()), { count: 1, bytes: image.data.byteLength })
    if (!verdict.ok) { setError(verdict.reason); focusEditor(); return }
    const name = image.name ?? 'pasted-image.png'
    const label = reserve(hash, name, image.data.byteLength, image.mediaType, false, restoredLabel)
    if (paste) insertAttachments([label])
    setUploading((n) => n + 1)
    setError(null)
    const machine = uploadTo
    try {
      const info = await uploadBytes(name, image.mediaType, image.data, props.currentThreadId, props.uploadMachine)
      // Native images accept data URIs, so previews need no temporary file.
      const path = `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      setAttachments((list) => list.some((a) => a.hash === hash) ? list : [...list, { ...info, path, hash, machine: info.uploadedTo ?? machine, label }])
    } catch (e) {
      if (paste) rollbackAttachment(label)
      setError(problemLine(e, { action: 'attach the image' }))
    } finally { pendingUploads.current.delete(hash); setUploading((n) => n - 1); focusEditor() }
  }

  // The image preview's Attach region (#1662) lands here as a paste would, at the cursor, for this pane's chat.
  const addImageNow = useRef(addClipboardImage)
  addImageNow.current = addClipboardImage
  useEffect(() => props.readOnly ? undefined : onComposerImage(pane.id, props.draftKey, {
    add: (image) => void addImageNow.current(image, true),
    focus: () => focusEditorRef.current(),
  }), [pane.id, props.draftKey, props.readOnly])

  /** A stale attachment's file, picked again: the new upload takes its place under the same label. */
  const reattach = useCallback(async (a: Attachment) => {
    const paths = await renderer.promptForPaths?.({ files: true, multiple: false, prompt: 'Re-attach' })
    const path = paths?.[0]
    if (!path) return
    setUploading((n) => n + 1)
    setError(null)
    try {
      const info = await uploadPath(path, props.currentThreadId, props.uploadMachine)
      setAttachments((list) => list.map((b) => (b.id === a.id ? { ...b, asset: info.id, name: info.name, media_type: info.media_type, size: info.size, path, machine: info.uploadedTo ?? uploadTo, stale: false } : b)))
    } catch (e) { setError(problemLine(e, { action: `attach ${a.name} again` })) }
    finally { setUploading((n) => n - 1); stableFocusEditor() }
  }, [renderer, props.currentThreadId, props.uploadMachine, uploadTo, stableFocusEditor])

  /** A large paste, attached as a text file like a pasted image. Its `@pastedN` chip takes the paste's place in the draft,
   *  so it sends at that position and opens the text preview on click. A failed upload puts the text back inline: nothing is lost. */
  const addPastedText = async (next: string, paste: LargePaste) => {
    const bytes = new TextEncoder().encode(paste.text)
    const hash = contentHash(bytes)
    const name = pastedTextName(occupied().map(a => a.name))
    const previous = attachmentsNow.current.find(a => a.hash === hash) ?? pendingUploads.current.get(hash)
    if (previous && !cancelledPastes.current.has(hash)) {
      // The same text is already attached: point at its chip instead of dropping this paste.
      const placed = withPasteToken(next, paste, `@${previous.label}`)
      textNow.current = placed.text
      noteKeystroke()
      setText(placed.text)
      setFeedback(alreadyAttachedText([previous.label]))
      focusEditor()
      return
    }
    if (pendingUploads.current.has(hash)) {
      // Still uploading: keep this paste inline rather than losing it or naming a chip that may never land.
      textNow.current = next
      noteKeystroke()
      setText(next)
      setFeedback(alreadyAttachedText([name]))
      return
    }
    const verdict = checkBudget(budgetUsage(occupied()), { count: 1, bytes: bytes.byteLength })
    if (!verdict.ok) {
      textNow.current = next
      setText(next)
      setError(verdict.reason)
      return
    }
    const label = reserve(hash, name, bytes.byteLength, 'text/plain', true)
    const placed = withPasteToken(next, paste, `@${label}`)
    textNow.current = placed.text
    noteKeystroke()
    setText(placed.text)
    setUploading((n) => n + 1)
    setError(null)
    setPasteNotices(list => [...list, { paste, name, hash, edit: placed.edit }])
    const machine = uploadTo
    try {
      const info = await uploadBytes(name, 'text/plain', bytes, props.currentThreadId, props.uploadMachine)
      const path = `data:text/plain;base64,${Buffer.from(bytes).toString('base64')}`
      if (!cancelledPastes.current.has(hash)) setAttachments((list) => list.some((a) => a.hash === hash) ? list : [...list, { ...info, path, hash, machine: info.uploadedTo ?? machine, label }])
      const settled = pasteUploadSettledSpoken({ ok: true, cancelled: cancelledPastes.current.has(hash), kept: keptPastes.current.has(hash), token: `@${label}`, bytes: paste.bytes })
      if (settled) offerPasteSpoken(pasteIdentity, settled)
    } catch (e) {
      if (!cancelledPastes.current.has(hash)) {
        setError(problemLine(e, { action: 'attach the pasted text' }))
        dismissPaste(hash)
        setText((current) => restorePastedText(current, paste, placed.edit))
        const settled = pasteUploadSettledSpoken({ ok: false, cancelled: false, kept: keptPastes.current.has(hash), token: `@${label}`, bytes: paste.bytes })
        if (settled) offerPasteSpoken(pasteIdentity, settled)
      }
    } finally { pendingUploads.current.delete(hash); cancelledPastes.current.delete(hash); keptPastes.current.delete(hash); setUploading((n) => n - 1) }
  }

  /** A thread dropped from the sidebar: a chip when its machine is reachable, else a snapshot file of its transcript. */
  const attachThreadSnapshot = async (thread: StateThread) => {
    const machineName = machineNameOf(thread.machineId)
    const cached = await cachedThreadBlocks(thread.id, thread.machineId).catch(() => null)
    let markdown: string | null = null
    let failure: string | null = null
    if (cached?.complete && cached.blocks.length) {
      markdown = threadSnapshotMarkdown(thread, cached.blocks, machineName ?? null)
    } else {
      // Page the whole history back by cursor, keeping only each page's
      // Markdown segment: a trimmed first page, or a kept copy of only the
      // newest page, must not become a snapshot with no beginning. A broken
      // cursor attaches nothing and says so.
      try {
        const client = requireThreadClient(thread.id, thread.machineId)
        markdown = await collectThreadSnapshotMarkdown(thread, machineName ?? null, async (beforeSeq) => {
          const page = await client.call('threads.get', {
            thread_id: thread.id,
            transcript_limit: SNAPSHOT_PAGE_ROWS,
            include_tool_output: false,
            ...(beforeSeq !== null ? { before_seq: beforeSeq, transcript_only: true } : {}),
          })
          return { blocks: seedFromGet(page).blocks, nextBeforeSeq: page.next_before_seq, rowCount: page.transcript.length }
        })
        if (!markdown) failure = `“${thread.title || 'Untitled thread'}” has no messages to snapshot yet.`
      } catch (e) {
        failure = e instanceof SnapshotHistoryError
          ? e.userText
          : cached?.blocks.length
            ? `“${thread.title || 'Untitled thread'}” is on ${machineName ?? 'another machine'}, which is away, and only a partial copy of it is kept here, so a snapshot would miss its beginning.`
            : `“${thread.title || 'Untitled thread'}” is on ${machineName ?? 'another machine'}, which is away, and no copy of it is kept here.`
      }
    }
    if (!markdown) {
      setError(failure)
      focusEditor()
      return
    }
    const bytes = new TextEncoder().encode(markdown)
    const hash = contentHash(bytes)
    const name = threadSnapshotName(thread, occupied().map(a => a.name))
    if (attachmentsNow.current.some((a) => a.hash === hash) || pendingUploads.current.has(hash)) { setFeedback(alreadyAttachedText([name])); focusEditor(); return }
    const label = reserve(hash, name, bytes.byteLength, 'text/markdown')
    setUploading((n) => n + 1)
    setError(null)
    const machine = uploadTo
    try {
      const info = await uploadBytes(name, 'text/markdown', bytes, props.currentThreadId, props.uploadMachine)
      const path = `data:text/markdown;base64,${Buffer.from(bytes).toString('base64')}`
      setAttachments((list) => list.some((a) => a.hash === hash) ? list : [...list, { ...info, path, hash, machine, label }])
      setFeedback(`Attached a snapshot of “${thread.title || 'Untitled thread'}”`)
    } catch (e) {
      setError(problemLine(e, { action: 'attach the thread snapshot' }))
    } finally { pendingUploads.current.delete(hash); setUploading((n) => n - 1); focusEditor() }
  }
  dropThreadRef.current = (threadId) => {
    const thread = getState().threads.find((t) => t.id === threadId)
    if (!thread || props.readOnly) return
    focusEditor()
    if (threadClientOrNull(thread.id, thread.machineId)) completion.insertThreadChip(thread)
    else void attachThreadSnapshot(thread)
  }

  /** The inline undo: the file goes away (or never lands) and the text returns to where the paste chip stood. */
  const finishPaste = (notice: Notice, inline: boolean) => {
    if (pendingUploads.current.has(notice.hash)) cancelledPastes.current.add(notice.hash)
    setAttachments(list => list.filter(a => a.hash !== notice.hash))
    dismissPaste(notice.hash)
    setText(current => inline ? restorePastedText(current, notice.paste, notice.edit) : withoutAttachment(current, notice.edit.token.slice(1)))
    offerPasteSpoken(pasteIdentity, { kind: inline ? 'inline' : 'removed', token: notice.edit.token })
    focusEditor()
  }

  /** Folders among dropped or pasted paths: path references on this computer, an explanation on another machine. */
  const addFolders = (folders: string[]) => {
    if (!folders.length) return
    if (!folderReferenceAllowed(props.remoteMachineName)) {
      setError(remoteFolderExplanation(props.remoteMachineName!, folders.length))
      return
    }
    // Nothing uploads and no size limit applies: the chip carries the path itself.
    if (completion.insertFolderChips(folders)) setFeedback(folders.length === 1 ? `Referenced folder ${folders[0]!.split(/[\\/]/).pop() || folders[0]}` : `Referenced ${folders.length} folders`)
  }

  const addFiles = async (picked?: string[], paste = false) => {
    const pickedPaths = picked ?? (await renderer.promptForPaths?.({ files: true, multiple: true, prompt: 'Attach' }))
    if (!pickedPaths?.length) return
    const { folders, files: paths } = partitionDropPaths(pickedPaths, (path) => { try { return statSync(path).isDirectory() } catch { return false } })
    addFolders(folders)
    if (!paths.length) { focusEditor(); return }
    // A file already attached (or on its way) is not attached again, however its path is spelled (`fileKey`).
    const { fresh, duplicates } = newFiles([...attachmentsNow.current, ...[...pendingPaths.current].map((path) => ({ path }))], paths)
    if (duplicates.length) setFeedback(alreadyAttachedText(duplicates.map((path) => path.split('/').pop() || path)))
    else if (!folders.length) setFeedback(null)
    // The per-message budget (`attachmentBudget.ts`): files that fit are added, the rest are refused by name.
    const usage = budgetUsage(occupied())
    const within: { path: string; key: string; label: string }[] = []
    const refused: string[] = []
    const emptyImages: string[] = []
    let refusal = ''
    for (const path of fresh) {
      const file = Bun.file(path)
      const name = path.split(/[\\/]/).pop() || path
      // A zero-byte image is refused at attach time, by name; other empty
      // files keep attaching as before.
      if (!file.size && uploadMediaType(name, file.type).startsWith('image/')) { emptyImages.push(name); continue }
      const verdict = checkBudget(usage, { count: 1, bytes: file.size })
      if (!verdict.ok) { refused.push(name); refusal = verdict.reason; continue }
      usage.count++
      usage.bytes += file.size
      const key = fileKey(path)
      const label = reserve(key, name, file.size, uploadMediaType(name, file.type))
      within.push({ path, key, label })
      pendingPaths.current.add(path)
    }
    if (paste) {
      const labels = new Map(attachmentsNow.current.filter(a => a.path && !a.path.startsWith('data:')).map(a => [fileKey(a.path), a.label]))
      insertAttachments(paths.flatMap(path => {
        const key = fileKey(path)
        return labels.get(key) ?? pendingUploads.current.get(key)?.label ?? []
      }))
    }
    const refusals = [
      ...emptyImages.map(emptyImageFileNotice),
      ...(refused.length ? [refusal + ' Not attached: ' + refused.join(', ') + '.'] : []),
    ]
    if (refusals.length) setError(refusals.join(' '))
    if (!within.length) { focusEditor(); return }
    setUploading(n => n + within.length)
    const machine = uploadTo
    for (const { path, key, label } of within) {
      try {
        const info = await uploadPath(path, props.currentThreadId, props.uploadMachine)
        // Checked again as it lands: another add may have raced it between this upload and the next render.
        setAttachments((list) => newFiles(list, [path]).fresh.length ? [...list, { ...info, path, machine: info.uploadedTo ?? machine, label }] : list)
      } catch (e) {
        if (paste) rollbackAttachment(label)
        setError(problemLine(e, { action: `attach ${path.split('/').pop()}` }))
      } finally {
        pendingUploads.current.delete(key)
        pendingPaths.current.delete(path)
        setUploading((n) => n - 1)
      }
    }
    focusEditor()
  }

  /** Folder… from the attach menu: the native directory picker, then path references like a drop. */
  const addFolder = async () => {
    if (!folderReferenceAllowed(props.remoteMachineName)) {
      setError(remoteFolderExplanation(props.remoteMachineName!, 1))
      focusEditor()
      return
    }
    const paths = await renderer.promptForPaths?.({ directories: true, files: false, multiple: true, prompt: 'Add folder' })
    if (paths?.length) addFolders(paths)
    focusEditor()
  }

  // A file made outside the composer (a preview recording) attaches like a picked one; attaching never sends.
  const addFilesLatest = useRef(addFiles)
  addFilesLatest.current = addFiles
  addFilesProxy.current = () => { void addFilesLatest.current() }
  useEffect(() => onComposerAttachFile(props.draftKey, path => void addFilesLatest.current([path])), [props.draftKey])

  // ---- model trigger ----
  const status = useMemo(() => (provider ? providers.find((p) => p.kind === provider.kind) : undefined), [provider, providers])
  const models = status?.models ?? EMPTY_MODELS
  const current = useMemo(() => (model ? findModel(models, model) : models.find((m) => m.is_default)), [models, model])
  const traits = useMemo(() => triggerTraits(current, model), [current, model])
  const effortLabel = useMemo(() => effort ?? selectorEffort(current, model) ?? selectedVariant(current, model)?.default_effort ?? current?.default_effort ?? null, [effort, current, model])
  const qualifier = useMemo(() => modelQualifier(models, current), [models, current])
  const canPickModel = !!props.onModelChange
  const canReload = canPickModel && !!status?.available && status.supports_model_switch
  const canPickProvider = !!props.onProviderChange
  const busyRun = async (work: () => Promise<void>) => {
    if (changingModel) return false
    setChangingModel(true)
    try {
      await work()
      return true
    } catch (e) {
      setError(problemLine(e, { action: 'change the model' }))
      return false
    } finally {
      setChangingModel(false)
    }
  }

  const triggerAccount = useMemo(
    () => (provider && provider.instance !== 'default' ? props.accounts.find(a => a.provider.kind === provider.kind && a.provider.instance === provider.instance) ?? null : null),
    [provider, props.accounts],
  )
  const triggerAcpAgent = useMemo(
    () => (provider?.kind === 'acp' ? props.acpAgents?.find((a) => a.instance === provider.instance) ?? null : null),
    [provider, props.acpAgents],
  )
  const acpIcons = useAcpIcons(triggerAcpAgent?.agent.registry_id ? [triggerAcpAgent.agent.registry_id] : [])
  const triggerAcpIcon = triggerAcpAgent?.agent.registry_id ? acpIcons[triggerAcpAgent.agent.registry_id] : undefined
  const modelName = current?.display_name ?? (model ? uncataloguedName(model) : provider?.kind === 'acp' ? triggerAccount?.name ?? triggerAcpAgent?.name ?? PROVIDER_LABEL.acp : provider ? PROVIDER_LABEL[provider.kind] : '')
  const tokenReferences = useMemo(
    () => (completion.tokens.length === 0 && attachmentRefs.length === 0
      ? NO_TOKEN_REFS
      : [...completion.tokens, ...attachmentRefs.map(({ token }) => ({ token, label: token }))]),
    [completion.tokens, attachmentRefs],
  )
  // Stable identities for the editor: a fresh wash array busts its decorations memo on every
  // render while a secret is held, and fresh theme/style objects cost an allocation plus the
  // native deep compare per keystroke.
  const secretWash = useMemo(
    () => secretCatch?.phase === 'detected' ? secretQueue.map(entry => ({ start: entry.match.start, end: entry.match.end })) : null,
    [secretCatch?.phase, secretQueue],
  )
  const editorTheme = useMemo(() => ({ caret: t.text }), [t.text])
  const editorStyle = useMemo(
    () => ({ width: '100%', fontSize: CHIP_FONT_SIZE, lineHeight: LINE_HEIGHT, color: t.text, fontFamily: FONT_UI, opacity: connected ? 1 : 0.6 }),
    [t.text, connected],
  )
  const canPreviewPdf = useCallback((a: Attachment) => (
    !!props.currentThreadId && !a.stale && isPdfAttachment(a.name, a.media_type) && (!!a.asset || (!!a.path && !a.path.startsWith('data:')))
  ), [props.currentThreadId])
  const openPdfAttachment = useCallback((a: Attachment) => {
    const tid = props.currentThreadId
    if (!tid || a.stale) return
    if (a.asset) openTab(tid, { kind: 'pdf', assetId: a.asset, name: a.name })
    else if (a.path && !a.path.startsWith('data:')) openTab(tid, { kind: 'file', path: a.path, root: 'thread' })
  }, [props.currentThreadId])
  /** Open the same preview from a draft token or its attachment tile. */
  const openTokenPreview = useCallback((token: string) => {
    const label = token.startsWith('@') ? token.slice(1) : token
    const target = attachments.find((a) => a.label === label)
    if (!target || target.stale) return
    if (canPreviewPdf(target)) { openPdfAttachment(target); return }
    if ((target.path && target.media_type.startsWith('image/')) || isTextAttachment(target.name, target.media_type)) setTextPreviewId(target.id)
  }, [attachments, canPreviewPdf, openPdfAttachment])
  const footerActionsRef = useRef<ComposerFooterActions>(null as unknown as ComposerFooterActions)
  footerActionsRef.current = {
    addFiles: () => void addFiles(),
    addFolder: () => void addFolder(),
    stashCurrent: () => stashCurrent(),
    copyPromptLink: () => copyPromptLink(),
    openStash: () => setStashOpen(true),
    toggleStash: () => { if (stashEntries.length) setStashOpen((open) => !open); else setFeedback(stashChord ? `No stashed prompts yet, ${shortcutLabel(chordCaps(stashChord).join(''))} stashes the current draft` : 'No stashed prompts yet') },
    sendClipboard: (target) => void sendClipboardTo(target),
    pasteClipboard: (source) => void readClipboardFrom(source).then((clip) => { if (clip !== null && edit(selection.start, selection.end, clip)) setFeedback('Pasted text') }),
    changeMode: (m) => props.onModeChange?.(m),
    changeInteractionMode: (m) => props.onInteractionModeChange?.(m),
    refreshModeRefusals: () => refreshModeRefusals(),
    loadPickerRefusals: props.loadPickerRefusals,
    registerModelPicker,
    openChange: (open) => {
      // A picker opened by pinning the footer back (#292) unpins on close.
      if (!open) setFooterPinned(false)
      // Self-heal a stale catalog without re-probing on every open.
      if (!open || (!canReload && !canPickProvider) || Date.now() - lastModelRefresh.current < 60_000) return
      lastModelRefresh.current = Date.now()
      void props.onReloadModels(false).catch(() => {})
    },
    modelChange: (next, nextEffort) => busyRun(() => props.onModelChange!(next || undefined, nextEffort)),
    effortChange: (next) => busyRun(() => props.onModelChange!(variantSelector(current, model) ?? model ?? undefined, next)),
    providerChange: (next, choice) => busyRun(() => props.onProviderChange!(next, choice)),
    browseCatalog: props.onBrowseCatalog
      ? (async (next, force) => {
          try {
            return await props.onBrowseCatalog!(next, !!force)
          } catch (e) {
            if (force) setError(problemLine(e, { action: 'reload the models' }))
            throw e
          }
        })
      : undefined,
    reload: () => {
      lastModelRefresh.current = Date.now()
      void props.onReloadModels(true).catch((e) => setError(problemLine(e, { action: 'reload the models' })))
    },
    accountChange: props.onAccountChange ? (instance) => busyRun(() => props.onAccountChange!(instance)) : undefined,
    changeDelivery: (m) => setDeliveryMode(m),
    submit: (override) => void submit(override),
    stop: () => requestStopRef.current(),
  }

  // Reasoning effort from the keyboard (#494): the shipped pair is
  // Control+Shift+comma / period on every platform, rebindable in
  // Settings › Keyboard like the other commands. A press steps once
  // through the picker's range and stops at its ends (the key then passes
  // through); the draft and focus never move, only the chip changes.
  // Rapid presses accumulate onto the pending target while a change is
  // still applying, so each press counts even before the daemon answers.
  const effortPending = useRef<string | null>(null)
  const effortApplying = useRef(false)
  const effortIdentity = `${props.currentThreadId ?? props.draftKey}:${provider?.kind ?? ''}:${provider?.instance ?? ''}:${model ?? ''}`
  const effortIdentityRef = useRef(effortIdentity)
  if (effortIdentityRef.current !== effortIdentity) {
    effortIdentityRef.current = effortIdentity
    if (!effortApplying.current) effortPending.current = null
  }
  const applyEffortPending = async () => {
    if (effortApplying.current || !props.onModelChange) return
    effortApplying.current = true
    setChangingModel(true)
    const identity = effortIdentity
    const selector = variantSelector(current, model) ?? model ?? undefined
    try {
      while (effortPending.current) {
        // The thread or model moved under a queued step: it named the old
        // range, so it drops instead of landing on the new one.
        if (effortIdentityRef.current !== identity) { effortPending.current = null; break }
        const want = effortPending.current
        effortPending.current = null
        await props.onModelChange(selector, want)
      }
    } catch (e) {
      effortPending.current = null
      setError(problemLine(e, { action: 'change the model' }))
    } finally {
      effortApplying.current = false
      setChangingModel(false)
    }
  }
  const effortKeyPress = (event: { key?: string | null; keyChar?: string | null; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } }): boolean => {
    let direction: -1 | 1 | null = null
    let command = ''
    for (const [id, step] of [['lower-reasoning-effort', -1], ['raise-reasoning-effort', 1]] as const) {
      const chord = commandChord(id)
      if (chord && chordMatches(chord, event)) { direction = step; command = id; break }
    }
    if (!direction) return false
    // A shipped default yields to a binding the person made themselves.
    if (!isCustomized(command) && customChordClaim(event, ['lower-reasoning-effort', 'raise-reasoning-effort'])) return false
    const nav = getNav()
    const group = focusedGroup()
    const focusedId = renderer.getFocusedElementId?.()
    const ownEditor = focusedId != null && focusedId === editor.current?.id
    const allowed = effortKeyAllowed({
      readOnly: !!props.readOnly,
      paneFocused: getFocusedPaneId() === hostLeaf(pane.id),
      paneFrozen: pane.frozen,
      pageHome: nav.page === 'home',
      settingsOpen: nav.settingsOpen,
      paletteOpen: nav.paletteOpen,
      navOverlayOpen: !!(nav.sessions || nav.archived || nav.handoff || nav.migrate),
      overlayOpen: kitOverlayOpen() || navMenuOpen() || navDialogOpen() || pickerMenuOpen() || fullscreenLayerOpen(),
      chatTabActive: !group || group.group.active === CHAT,
      terminalFocused: terminalHasFocus(),
      dockFocused: getActiveRegion() === 'dock' && !ownEditor,
      editorFocused: editorHasFocus(),
      cardFocused: cardHasFocus(),
      otherEditableFocused: (editableHasFocus() || keyboardOwnerFocused(focusedId)) && !ownEditor,
      composing: !!tokenEditor.current?.selection().composing,
      canPickModel,
    })
    if (!allowed) return false
    // Another change (the picker) is still applying; the press passes
    // through rather than queueing a step from a stale value.
    if (changingModel && !effortApplying.current) return false
    const range = effortRange({ current, model, effort, fallbackEfforts: status?.supported_efforts, refusals: modeRefusals })
    const next = stepEffort(range, effortPending.current ?? range.value, direction)
    if (!next) return false
    effortPending.current = next
    void applyEffortPending()
    return true
  }
  const effortKeyPressRef = useRef(effortKeyPress)
  effortKeyPressRef.current = effortKeyPress
  useEffect(() => addWindowKeyHandler((event) => effortKeyPressRef.current(event)), [])

  const quoteChips = useMemo(() => (
    <QuoteChips
      onSend={() => { void submitLatest.current() }}
      quotes={quotes}
      paneId={pane.id}
      onComment={(id, comment) => setQuotes((list) => list.map((quote) => (quote.id === id ? { ...quote, comment } : quote)))}
      onRemove={(id) => setQuotes((list) => list.filter((quote) => quote.id !== id))}
    />
  ), [quotes, pane.id])
  const notices = useMemo(() => pasteNotices.map(notice => ({
    notice, file: attachments.find(a => a.hash === notice.hash && !a.stale && !moving.has(a.id)),
  })).filter(({ notice, file }) => file || pendingUploads.current.has(notice.hash)), [pasteNotices, attachments, moving, uploading])
  const [showAttachments, setShowAttachments] = useState(false)
  const attachmentCount = attachments.length + uploading
  useEffect(() => { if (!attachmentCount) setShowAttachments(false) }, [attachmentCount])
  // Keep standalone drops and expired files visible until they have usable chips.
  const compactAttachments = useMemo(() => {
    if (!attachmentCount) return false
    const tokens = new Set(tokenText(text, tokenReferences).spans.map(span => span.token))
    return attachments.every(a => !a.stale && tokens.has('@' + a.label))
  }, [attachmentCount, attachments, text, tokenReferences])
  const details = !compactAttachments || showAttachments
  const attachmentToggle = useMemo(() => compactAttachments && <Button variant="ghost" size="sm" testId="attachment-toggle"
    label={(details ? 'Hide' : 'Manage') + ' attachments (' + attachmentCount + ')'}
    onClick={() => setShowAttachments(open => !open)}>
    <Icon source={G.paperclip} size={15} color={t.textSecondary} />
    <Label size={12} weight={500} color={t.text}>{String(attachmentCount)}</Label>
  </Button>, [compactAttachments, details, attachmentCount, t])
  const noticeIds = useMemo(() => new Set(notices.flatMap(n => n.file ? [n.file.id] : [])), [notices])
  // Reference only, borrowed or fresh: no upload is deleted here. A fresh
  // upload nobody references is reclaimed by the daemon sweep after its
  // grace, and a borrowed one stays the original thread's file.
  const removeAttachment = useCallback((a: Attachment) => {
    setAttachments(list => list.filter(item => item.id !== a.id))
    setText(current => withoutAttachment(current, a.label))
    stableFocusEditor()
  }, [stableFocusEditor])
  // Keep the chip and its position. Upload a new asset, so a borrowed upload or the file on disk never changes.
  const saveAttachmentText = useCallback(async (source: Attachment, value: string) => {
    const bytes = new TextEncoder().encode(value)
    const hash = contentHash(bytes)
    const validate = () => {
      const current = attachmentsNow.current
      if (!current.includes(source) || source.stale || movingNow.current.has(source.id)) throw new Error('The attachment changed. Open it again to edit.')
      const others = current.filter(a => a !== source)
      if (others.some(a => a.hash === hash) || pendingUploads.current.has(hash)) throw new Error('This text is already attached.')
      const budget = checkBudget(budgetUsage([...others, ...pendingUploads.current.values()]), { count: 1, bytes: bytes.length })
      if (!budget.ok) throw new Error(budget.reason)
    }
    validate()
    setUploading(n => n + 1)
    try {
      const info = await uploadBytes(source.name, source.media_type, bytes, props.currentThreadId, props.uploadMachine)
      validate()
      const path = `data:${source.media_type};base64,${Buffer.from(bytes).toString('base64')}`
      const updated = { ...source, id: info.id, asset: info.id, machine: info.uploadedTo ?? uploadTo, size: info.size, hash, path, borrowed: false }
      setAttachments(list => list.map(a => a === source ? updated : a))
      // Paste inline must restore the saved version, including repeated mentions of the same chip.
      if (source.hash) setPasteNotices(list => list.map(n => n.hash === source.hash
        ? { ...n, hash, paste: { ...n.paste, text: value, end: n.paste.start + value.length, bytes: bytes.length } } : n))
    } finally { setUploading(n => n - 1) }
  }, [props.currentThreadId, props.uploadMachine, uploadTo])
  const attachmentTray = useMemo(() => (
    <Attachments
      items={attachments}
      noticeIds={noticeIds}
      collapsed={!details}
      uploading={uploading}
      moving={moving}
      onRemove={removeAttachment}
      onSaveText={props.readOnly || sending ? undefined : saveAttachmentText}
      onReattach={reattach}
      onPreviewClose={stableFocusEditor}
      tileNodes={tileNodes.current}
      textPreviewId={textPreviewId}
      onTextPreviewId={setTextPreviewId}
      onPreviewPdf={props.currentThreadId ? openPdfAttachment : undefined}
    />
  ), [attachments, uploading, moving, reattach, stableFocusEditor, textPreviewId, noticeIds, details, removeAttachment, props.currentThreadId, openPdfAttachment, props.readOnly, sending, saveAttachmentText])

  // The compact strip in prompt order: ordering scans the draft, so it recomputes only when
  // the text or the attachments move, not on selection, hover or streaming renders.
  const stripItems = useMemo(() => details ? [] : inPromptOrder(text, attachments.filter(a => !noticeIds.has(a.id))).map(a => ({
    remove: () => removeAttachment(a),
    label: a.label, name: a.name, image: a.media_type.startsWith('image/') ? a.path : undefined,
    open: () => a.media_type.startsWith('image/') || isTextAttachment(a.name, a.media_type) || canPreviewPdf(a) ? openTokenPreview(a.label) : setShowAttachments(true),
  })), [details, text, attachments, noticeIds, removeAttachment, openTokenPreview, canPreviewPdf])

  // Escape in the composer (#735), on the whole composer stack so a press from
  // a footer chip (where focus lands after a picker closes) counts too. Inner
  // handlers that claimed the press marked it prevented (the editor's secret,
  // queued-edit and completion branches, a picker's close, a tooltip's hide);
  // the claim order itself is `composer/escapeStop.ts`. An action here consumes
  // the press, so no window handler also takes it; `none` lets it travel on to
  // the approval and held-card window handlers, which own their Escape.
  const onComposerEscape = (e: { key?: string; modifiers?: { cmd?: boolean; alt?: boolean; ctrl?: boolean; shift?: boolean }; defaultPrevented?: boolean; preventDefault: () => void; stopPropagation?: () => void }) => {
    const m = e.modifiers
    if (e.key !== 'escape' || e.defaultPrevented || m?.cmd || m?.alt || m?.ctrl || m?.shift) return
    const approval = pane.get().open.pendingApprovals[0]
    const editorFocused = !!editor.current && renderer.getFocusedElementId?.() === editor.current.id
    const cardClaims = !!approval && approval.thread_id === props.currentThreadId && editorFocused && !pane.frozen
      && ((empty && !sending && (!!cardKeyHandler(approval.id) || isRowCard(approval)))
        || (isCardHeld(approval.id) && !isSensitiveCard(approval)))
    const nav = getNav()
    const quote = getQuoteSelection()
    const menu = getMessageMenu()
    const find = getFind(pane.id)
    const action = composerEscapeAction({
      composing: selection.composing,
      secretCaught: secretCatchRef.current.length > 0,
      secretNameOpen: secretCatchRef.current[0]?.phase === 'name',
      secretStoring: secretStoringRef.current !== null,
      editingQueued: !!editingQueuedRef.current,
      completionOpen: completion.menuOpen,
      stashOpen: stashOpen && stashEntries.length > 0,
      selectionActive: (!!quote && quote.paneId === pane.id && (!props.currentThreadId || quote.threadId === props.currentThreadId))
        || (!!menu && menu.paneId === pane.id && (!props.currentThreadId || menu.threadId === props.currentThreadId)),
      findOpen: !!find && (!props.currentThreadId || find.threadId === props.currentThreadId),
      blocked: cardClaims || pickerMenuOpen() || navMenuOpen() || navDialogOpen() || kitOverlayOpen() || fullscreenLayerOpen() || nav.paletteOpen || nav.settingsOpen,
      running: !!running,
      starting: !!props.starting,
      hasStop: !!props.onStop,
      readOnly: !!props.readOnly,
      stopping,
    })
    if (action === 'none') return
    e.preventDefault()
    e.stopPropagation?.()
    if (action === 'keep-secret') keepSecret(false)
    else if (action === 'cancel-secret-name') { setHeadPhase('detected'); focusEditor() }
    // 'secret-storing': consumed above, the pending store is left alone.
    else if (action === 'cancel-queued-edit') { setEditingQueued(null); setFeedback('Edit cancelled, the text stays as a draft') }
    else if (action === 'dismiss-completion') completion.onKey('escape', false)
    else if (action === 'close-stash') setStashOpen(false)
    else if (action === 'clear-selection') { closeMessageMenu(); clearQuoteSelection(); clearNativeSelection() }
    else if (action === 'close-find') closeFind(pane.id)
    else if (action === 'stop') requestStopRef.current()
    // 'stopping': consumed above, no second interrupt.
  }

  // The footer stands down only in a started chat with a one-line draft and
  // nothing held above or under the editor (#292). While IME composition is
  // marked, the current state holds, so the layout never moves under a
  // composition. Queue and request notices above the composer are outside
  // this state and stay visible either way.
  const singleRowWanted = composerSingleRow({
    started: !!props.currentThreadId,
    launch: !!props.launch,
    chatOnly: !!props.chatOnly,
    legacy,
    lines: editorLines,
    hasNewline: text.includes('\n'),
    attachments: attachments.length > 0,
    quotes: quotes.length > 0,
    notices: notices.length > 0,
    message: !!feedback || !!error,
    editingQueued: !!editingQueued,
    stashOpen: stashOpen && stashEntries.length > 0,
    secretCaught: !!secretCatch,
    elevatedMode: mode === 'auto' || mode === 'full-access'
      || (!!props.interactionMode && props.interactionMode !== 'default'),
    footerPinned,
  })
  if (!selection.composing) singleRowHeld.current = singleRowWanted
  const singleRow = singleRowHeld.current

  const addControl = <ComposerAdd machines={machines} empty={empty} readOnly={!!props.readOnly} stashCount={stashEntries.length} actionsRef={footerActionsRef} />
  const submitControl = <ComposerSubmit chatOnly={!!props.chatOnly} stopping={stopping} showLabel={cardWidth == null || cardWidth >= (legacy ? 620 : 360)} running={!!running} palConsultationsRunning={!!props.palConsultationsRunning} starting={!!props.starting} sending={sending} canSteer={props.canSteer}
    steering={steering} deliveryMode={deliveryMode} canSend={canSend} disabledReason={disabledReason}
    advanceHint={props.advanceHint} compare={props.compare} hasStop={!!props.onStop} actionsRef={footerActionsRef} />

  return (
    <div ref={measureOverlay} testId="composer-overlay" onKeyDown={onComposerEscape} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', maxWidth: columnWidth }}>
      {props.above}
      <PanelPresence show={!!secretCatch}>
        <PanelEnter>
          {secretCatch && (secretCatch.phase === 'detected' || !secretWorkspace
            ? <SecretDetected match={secretCatch.match} heldCount={secretQueue.length} workspace={secretWorkspace} onKeep={() => keepSecret(false)} onStore={() => setHeadPhase('name')} />
            : <SecretNameForm key={secretCatch.id} secretId={secretCatch.id} match={secretCatch.match} workspace={secretWorkspace} storeBlocked={externalSecretStore ? `Wait for ${externalSecretStore.name} to finish storing in ${externalSecretStore.file}.` : null} speakStoreBlocked={speakStoreBlocked} onCancel={() => { setHeadPhase('detected'); focusEditor() }} onStored={secretStored} onStoreFailed={secretStoreFailed} onStoringChange={setSecretStoring} />)}
        </PanelEnter>
      </PanelPresence>
      <PanelPresence show={stashOpen && stashEntries.length > 0}>
        <PanelEnter>
          <TrayFrame testId="stash-list">
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, paddingTop: 4, paddingBottom: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 6, paddingRight: 2, minHeight: 32, borderBottomWidth: 1, borderColor: t.borderLight }}>
                <Icon source={G.stash} size={14} color={t.textSecondary} />
                <Label color={t.text} size={13} lineHeight={18} weight={500}>Stashed prompts</Label>
                <Label color={t.textTertiary} size={12} lineHeight={16}>{`${stashEntries.length} of 100`}</Label>
                <div style={{ flexGrow: 1 }} />
                <IconButton testId="stash-close" label="Close stashed prompts" icon={A.closeStash} motion="closeStash" glyph={12} size="sm" onClick={() => { setStashOpen(false); focusEditor() }} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 220, overflowY: 'scroll' }}>
                <StashRows>{() => stashEntries.map((entry) => (
                  <div key={entry.id} testId={`stash-entry-${entry.id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44, paddingLeft: 6, paddingRight: 2, minWidth: 0, borderRadius: 8, hover: { backgroundColor: t.buttonSecondaryHover } }}>
                    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
                      <Label color={t.text} size={13} lineHeight={17} truncate>{stashPreview(entry)}</Label>
                      <Label color={t.textTertiary} size={11} lineHeight={14} truncate>
                        {[new Date(entry.at).toLocaleString(), entry.attachments.length ? `${entry.attachments.length} attachment${entry.attachments.length === 1 ? '' : 's'}` : '', entry.machine && entry.machine !== uploadTo ? `uploads on ${machineName(entry.machine)}` : ''].filter(Boolean).join(' · ')}
                      </Label>
                    </div>
                    <Button variant="ghost" size="sm" testId={`stash-restore-${entry.id}`} onClick={() => restoreStash(entry)}>Restore</Button>
                    <IconButton testId={`stash-delete-${entry.id}`} label="Delete stashed prompt" icon={A.deleteStash} motion="deleteStash" glyph={12} size="sm" onClick={() => { stashes.remove(entry.id); undoToast('Draft discarded', () => { stashes.add(entry) }) }} />
                  </div>
                ))}</StashRows>
              </div>
            </div>
          </TrayFrame>
        </PanelEnter>
      </PanelPresence>
      {details && attachments.length > 0 && (
        <div testId="attachment-budget" role="status" aria-label={`Attachments: ${budgetLabel(budgetUsage(attachments))}`} style={{ display: 'flex', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginLeft: 6, marginBottom: 4 }}>
          <Label color={t.textTertiary} size={12} lineHeight={16}>{`Attachments ${budgetLabel(budgetUsage(attachments))}`}</Label>
        </div>
      )}
      <div
        ref={(el) => {
          card.current = el
        }}
        testId="composer-drop-zone"
        onFileDragChange={(e) => { (e as { stopPropagation?: () => void }).stopPropagation?.(); setDragOver(!!e.hovered && !props.readOnly) }}
        onFileDrop={(e) => {
          (e as { stopPropagation?: () => void }).stopPropagation?.()
          setDragOver(false)
          if (props.readOnly || !e.paths?.length) return
          void addFiles(e.paths)
        }}
        backdrop={legacy && surface.editor ? { ...surface.editor, radius } : undefined}
        style={{
          position: 'relative', display: 'flex', flexDirection: 'column', width: '100%',
          ...(legacy && {
            borderRadius: radius, borderWidth: 1, backgroundColor: surface.fill,
            borderColor: g.on ? g.frostRim : t.variant === 'dark' ? 'rgba(252, 252, 252, 0.052)' : 'rgba(13, 13, 13, 0.076)',
          }),
        }}
      >
        <div testId="composer-editor" backdrop={legacy && !props.chatOnly ? undefined : surface.editor} style={{
          position: 'relative', display: 'flex', flexDirection: 'column', width: '100%',
          borderTopLeftRadius: COMPOSER_RADIUS, borderTopRightRadius: COMPOSER_RADIUS,
          borderBottomLeftRadius: COMPOSER_RADIUS, borderBottomRightRadius: surface.attached && !props.chatOnly && !singleRow ? 0 : COMPOSER_RADIUS,
          ...((props.chatOnly || singleRow || (!legacy && !surface.attached)) && { borderWidth: 1, borderColor: t.border }),
          backgroundColor: legacy && !props.chatOnly ? undefined : surface.fill,
          ...(props.chatOnly && props.readOnly ? { opacity: 0.5, pointerEvents: 'none' as const } : {}),
        }}>
          {surface.attached && !props.chatOnly && !singleRow && <EditorTop size={COMPOSER_RADIUS} border={t.border} />}
          {completion.menu(cardWidth)}
          {/* `dragOver && border-[color:var(--color-border-focus)]` with the card's `transition-colors duration-200`. */}
          <DropHighlight over={dragOver || threadDropHover} radius={legacy ? radius : COMPOSER_RADIUS} color={t.v('--color-border-focus')} />
          <div style={{ display: 'flex', flexDirection: 'column', ...(legacy ? { paddingTop: 14, paddingBottom: 8, paddingLeft: 16, paddingRight: 16 } : { padding: 7 }) }}>
            {quoteChips}
            {!details && attachments.length > noticeIds.size && <AttachmentStrip items={stripItems} />}
            {/* Four compact rows. Larger batches scroll independently of the editor. */}
            <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 112, overflowY: 'scroll' }}>
              {/* A pending paste notice always shows, compact tray or not: the conversion is never silent and the inline undo stays one click away. Its file is left out of the strip and tray above, so it has one row and one remove control. */}
              <PasteNoticeAnnouncer identity={pasteIdentity} />
              {notices.map(({ notice, file }) => <PasteNotice key={notice.hash} paste={notice.paste} name={notice.name} token={notice.edit.token}
                onPreview={file ? () => setTextPreviewId(file.id) : undefined}
                onInline={() => finishPaste(notice, true)}
                onKeep={() => { dismissPaste(notice.hash); const kept = pasteKeepSpoken(pendingUploads.current.has(notice.hash), notice.edit.token); if (kept) offerPasteSpoken(pasteIdentity, kept); else keptPastes.current.add(notice.hash); focusEditor() }}
                onRemove={() => finishPaste(notice, false)} />)}
              {attachmentTray}
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, minWidth: 0 }}>
              {(!legacy || props.chatOnly) && addControl}
              <div onAuxClick={openEditMenu} style={{ position: 'relative', display: 'flex', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, marginTop: legacy ? 0 : 5, marginBottom: legacy ? 0 : 5 }}>
                {!text && (
                  <div testId="composer-placeholder" paintTransform={props.placeholderEnter} style={{ position: 'absolute', top: 0, left: 0, right: 0, pointerEvents: 'none' }}>
                    <Label color={legacy ? muted(t, 0.4) : t.textSecondary} lineHeight={LINE_HEIGHT} truncate>
                      {props.placeholder ?? (legacy ? 'Ask anything, @ to mention, $ skills, or / commands' : DEFAULT_PLACEHOLDER)}
                    </Label>
                  </div>
                )}
                <TokenTextarea
                  editorRef={tokenEditor}
                  onEditorError={setError}
                  wash={secretWash}
                  references={tokenReferences}
                  nativeRef={(el) => {
                    editor.current = el
                  }}
                  interceptKeys={COMPOSER_KEYS}
                  onKeyUp={(e) => {
                    if (previewSteer && process.platform === 'linux') setSteerHeld(isPrimaryNotAltGr(e.modifiers))
                    if (e.key && (e.key.length > 1 || e.modifiers?.cmd || e.modifiers?.ctrl || e.modifiers?.alt)) readSelection()
                  }}
                  testId="composer"
                  autoFocus={!pane.frozen && getFocusedPaneId() === pane.id}
                  onFocus={() => { if (!pane.frozen) focusPane(pane.id) }}
                  value={text}
                  readOnly={props.readOnly || (!!props.launch && sending)}
                  minRows={legacy ? 2 : 1}
                  maxRows={maxRows}
                  onClick={readSelection}
                  onChange={(e) => {
                    const selection = readSelection()
                    setFeedback(pastePending.current ? 'Pasted text' : null)
                    pastePending.current = false
                    const pasteInline = pasteInlinePending.current
                    pasteInlinePending.current = false
                    if (approvalDigit.current && e.value === approvalDigit.current) setText('')
                    else {
                      const next = e.value ?? ''
                      // Every way text arrives (⌘V, the menu, a drop) comes through here, so the scan reads what was inserted.
                      const inserted = props.readOnly ? null : insertedRange(textNow.current, next)
                      // Every recognized key in the insert is held, including a second paste while earlier keys
                      // still wait for a choice; none of them is left as ordinary draft text.
                      const hits = scanInsertedSecrets(next, inserted)
                      if (hits.length) {
                        const queue = secretCatchRef.current
                        const fresh = newHeldSecrets(queue.map(entry => entry.match), hits, keptSecrets)
                        if (fresh.length) setSecretQueue([...queue, ...fresh.map(match => ({ id: nextSecretIdRef.current++, match, phase: 'detected' as const }))])
                      }
                      // A very large paste attaches as a text file instead (`composer/largePaste.ts`); the secret catcher wins
                      // when both apply, IME composition text is never converted, and the paste-inline shortcut stays inline.
                      const large = !hits.length && !selection?.composing ? scanLargePaste(next, inserted, pasteInline) : null
                      if (large) {
                        setFeedback(null)
                        void addPastedText(next, large)
                      } else {
                        // A pasted thread link (or copied reference) becomes a thread chip; typed text never converts.
                        const links = !selection?.composing && inserted && inserted.end - inserted.start > 1 ? threadLinksInText(next.slice(inserted.start, inserted.end)) : []
                        textNow.current = next
                        // Editing a recalled prompt makes it a normal draft (`composer/promptDraft.ts`).
                        setRecall((s) => recallEdited(s, next))
                        // A card waiting for a pause (`requests/typingGuard.ts`) starts its idle window over.
                        noteKeystroke()
                        setText(next)
                        if (inserted && links.length) completion.insertThreadLinks(next, inserted.start, links)
                      }
                    }
                    if (error) setError(null)
                  }}
                  onKeyDown={(e) => {
                    readSelection()
                    // Not with Alt: Windows sends AltGr as Ctrl+Alt (Hungarian AltGr+V is `@`), which is text, not a paste.
                    if (isPrimaryChord(e.modifiers, { shift: 'any' }) && e.key === 'v' && !props.readOnly) {
                      if (pasteAttachments()) { e.preventDefault(); return }
                      // An ordinary paste reads both clipboard flavors so links come back as Markdown
                      // (`composer/pasteRich.ts`); with Shift it is the plain-text paste that also stays
                      // inline however large it is, and an IME composition keeps the native path too.
                      if (!tokenEditor.current?.selection().composing) {
                        e.preventDefault()
                        const sel = tokenEditor.current?.selection()
                        pasteText(sel ? { start: sel.start, end: sel.end } : { start: textNow.current.length, end: textNow.current.length }, !!e.modifiers?.shift)
                        return
                      }
                      pastePending.current = true
                    }
                    // Native navigation is applied after the key notification.
                    if (['left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown'].includes(e.key ?? '')) setTimeout(readSelection, 32)
                    // Marked IME input bypasses native interception. Do not turn
                    // its ordinary key notification into a completion or send.
                    if (['up', 'down', 'enter', 'tab', 'escape'].includes(e.key ?? '') && (e as typeof e & { requestId?: number }).requestId == null) return
                    // A caught key: ↵ goes to the name form (the message is not sent: a key must not go out by habit), ⌘↵ keeps it
                    // as text and sends, Esc keeps it as text from detection or cancels the name form back to detection.
                    // While a store is pending, neither chord keeps the raw key as text.
                    const caught = secretCatchRef.current[0]
                    // Steer or send and advance (#35): mod+enter by default, rebindable in Settings, Keyboard.
                    // Never during IME composition; a bare hand-edited chord does not steal typing, and the
                    // shipped default yields to an explicit binding on the same chord.
                    const steerAdvance = commandChord('steer-or-send-and-advance')
                    const steerAdvanceKey = !!steerAdvance && chordMatches(steerAdvance, e) && !tokenEditor.current?.selection().composing
                      && (steerAdvance.mod || steerAdvance.ctrl || steerAdvance.alt || /^f\d+$/.test(steerAdvance.key))
                      && (isCustomized('steer-or-send-and-advance') || !customChordClaim(e, ['steer-or-send-and-advance']))
                    if (caught && steerAdvanceKey) { e.preventDefault(); keepSecret(true); return }
                    if (caught?.phase === 'detected' && e.key === 'enter' && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.ctrl) {
                      e.preventDefault()
                      if (secretWorkspace) setHeadPhase('name')
                      return
                    }
                    if (caught && e.key === 'escape') {
                      e.preventDefault()
                      if (secretStoringRef.current === null) {
                        if (caught.phase === 'name') setHeadPhase('detected')
                        else keepSecret(false)
                      }
                      return
                    }
                    // Esc leaves a queued edit: the text stays as a normal draft.
                    if (editingQueuedRef.current && e.key === 'escape') { e.preventDefault(); setEditingQueued(null); setFeedback('Edit cancelled, the text stays as a draft'); return }
                    // Stash (`composer/stash.ts`): ⌘⇧S by default, rebindable in Settings › Keyboard (#35).
                    // Never during IME composition; a bare hand-edited chord does not steal typing, and
                    // the shipped default yields to an explicit binding on the same chord.
                    const stash = commandChord('stash-draft')
                    if (stash && chordMatches(stash, e) && !props.readOnly && !tokenEditor.current?.selection().composing
                      && (stash.mod || stash.ctrl || stash.alt || stash.key.length > 1)
                      && (isCustomized('stash-draft') || !customChordClaim(e, ['stash-draft']))) {
                      e.preventDefault(); stashCurrent(); return
                    }
                    // Queued editing: ⌘⇧E by default, rebindable in Settings › Keyboard (#35). Never during
                    // IME composition; a bare hand-edited chord does not steal typing, and the shipped
                    // default yields to an explicit binding on the same chord.
                    const editQueued = commandChord('edit-newest-queued')
                    if (editQueued && chordMatches(editQueued, e) && !props.readOnly && !tokenEditor.current?.selection().composing
                      && (editQueued.mod || editQueued.ctrl || editQueued.alt || editQueued.key.length > 1)
                      && (isCustomized('edit-newest-queued') || !customChordClaim(e, ['edit-newest-queued']))) {
                      e.preventDefault()
                      const last = currentQueue()?.at(-1)
                      if (last) editQueuedItem(last)
                      else setFeedback('No queued follow-up to edit')
                      return
                    }
                    // Send oldest queued: ⌘⇧↵ by default, rebindable in Settings › Keyboard (#35). Never
                    // during IME composition; a bare hand-edited chord does not steal typing, and the shipped
                    // default yields to an explicit binding on the same chord.
                    const sendOldest = commandChord('send-oldest-queued')
                    if (sendOldest && chordMatches(sendOldest, e) && !props.readOnly && !tokenEditor.current?.selection().composing
                      && (sendOldest.mod || sendOldest.ctrl || sendOldest.alt || /^f\d+$/.test(sendOldest.key))
                      && (isCustomized('send-oldest-queued') || !customChordClaim(e, ['send-oldest-queued']))) {
                      e.preventDefault(); sendOldestQueued(); return
                    }
                    // The recorded chord steers while a turn runs, even with a completion menu open. With nothing
                    // running it is send-and-advance (#256): send, then move to the next thread (or start this chat in
                    // the background).
                    if (steerAdvanceKey) {
                      e.preventDefault()
                      void submit(running && !props.chatOnly ? 'steer' : 'queue', !running)
                      return
                    }
                    if ((e.key === 'up' || e.key === 'down') && (e.modifiers?.cmd || e.modifiers?.alt || e.modifiers?.ctrl || e.modifiers?.shift)) return
                    if (completion.onKey(e.key ?? '', !!e.modifiers?.shift, !!e.modifiers?.ctrl, !!e.modifiers?.alt, !!e.modifiers?.cmd)) {
                      e.preventDefault()
                      return
                    }
                    // ↑/↓ recall this thread's sent prompts from an empty composer (`composer/promptDraft.ts`); a pending
                    // approval card takes the arrows first (the window handler above routes them to the card).
                    if (e.key === 'up' || e.key === 'down') {
                      const approval = pane.get().open.pendingApprovals[0]
                      const cardTakesArrows = !!approval && approval.thread_id === props.currentThreadId && (!!cardKeyHandler(approval.id) || isRowCard(approval))
                      if (!cardTakesArrows && recallStep(e.key)) { e.preventDefault(); return }
                    }
                    if (e.key === 'down' && empty && props.onEmptyDown?.()) {
                      e.preventDefault()
                      return
                    }
                    if (e.key === 'enter' && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.ctrl && !e.modifiers?.cmd) {
                      e.preventDefault()
                      void submit()
                    }
                  }}
                  onSubmit={() => { void submit() }}
                  theme={editorTheme}
                  style={editorStyle}
                />
                {editMenu && (
                  <ContextMenu at={editMenu} priority={9} width={192} testId="composer-edit-menu" onClose={() => setEditMenu(null)}>
                    {editRows({ value: editMenu.value, start: editMenu.start, end: editMenu.end, disabled: !!props.readOnly || (!!props.launch && sending) || editMenu.composing }).map(row => (
                      <MenuItem key={row.action} id={row.action} label={row.label} shortcut={row.shortcut} disabled={row.disabled}
                        testId={`composer-edit-${row.action}`} onSelect={() => actEditMenu(row.action)} />
                    ))}
                  </ContextMenu>
                )}
              </div>
              {/* The queue and task toggle rides in the single row, so queued follow-ups stay reachable while the footer is down. */}
              {singleRow && <FooterActivity />}
              {(!legacy || props.chatOnly) && submitControl}
            </div>
            {editingQueued && (
              <div testId="queued-editing" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, paddingTop: 6, borderTopWidth: 1, borderColor: t.borderLight }}>
                <Icon source={G.pencil} size={13} color={t.textSecondary} />
                <Label color={t.textSecondary} size={12} truncate style={{ flexShrink: 1 }}>Editing queued follow-up · Enter to save</Label>
                <div style={{ flexGrow: 1 }} />
                <Button variant="ghost" size="sm" testId="queued-edit-cancel" onClick={() => { setEditingQueued(null); setFeedback('Edit cancelled, the text stays as a draft'); focusEditor() }}>Cancel</Button>
                <Button variant="primary" size="sm" testId="queued-edit-save" disabled={!canSend} onClick={() => void submit()}>Save</Button>
              </div>
            )}
            {externalSecretStore && secretCatch?.phase !== 'name' && <div testId="secret-store-pending" {...(pendingSecretSpeaker ? { role: 'status', 'aria-label': `Storing ${externalSecretStore.name} in ${externalSecretStore.file}` } : {})}><Label color={muted(t, 0.6)} size={12}>{`Storing ${externalSecretStore.name} in ${externalSecretStore.file}…`}</Label></div>}
            {feedback && <div testId="composer-feedback" role="status" aria-label={feedback}><Label color={muted(t, 0.6)} size={12}>{feedback}</Label></div>}
            {error && (
              <div testId="composer-error" role="alert" aria-label={error} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingTop: 6, paddingLeft: 6, paddingRight: 6, gap: 6 }}>
                <Label color={t.red} size={12} lineHeight={16} style={{ width: '100%', minWidth: 0, whiteSpace: 'normal' }}>
                  {error}
                </Label>
                {canResetBranch && (
                  <Button testId="composer-use-current" size="sm" icon={G.reset} motion="resetDefaults" style={{ alignSelf: 'flex-start' }}
                    onClick={() => { patchDraft({ baseBranch: null }, pane.id); focusEditor() }}>
                    Use current branch
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
        {!props.chatOnly && !singleRow && (
        <ComposerFooter
          legacyControls={legacy ? { add: addControl, submit: submitControl } : undefined}
          attached={surface.attached}
          fill={surface.fill}
          launch={!!props.launch}
          empty={empty}
          readOnly={!!props.readOnly}
          attachmentToggle={attachmentToggle}
          stashCount={stashEntries.length}
          stashOpen={stashOpen}
          lockMode={props.lockMode}
          allowModeReselect={props.allowModeReselect}
          mode={mode}
          interactionMode={props.interactionMode}
          provider={provider}
          providers={providers}
          status={status}
          machinePicker={props.machinePicker}
          currentThreadId={props.currentThreadId}
          chatKey={props.currentThreadId ? `thread:${props.currentThreadId}` : props.draftKey}
          running={!!running}
          agentsOn={props.agentsOn}
          model={model}
          effort={effort}
          current={current}
          triggerAccount={triggerAccount}
          modelName={modelName}
          qualifier={qualifier}
          traits={traits}
          effortLabel={effortLabel}
          canPickModel={canPickModel}
          canPickProvider={canPickProvider}
          canReload={canReload}
          hasBrowseCatalog={!!props.onBrowseCatalog}
          hasAccountChange={!!props.onAccountChange}
          catalogLoading={props.catalogLoading}
          changingModel={changingModel}
          accounts={props.accounts}
          acpAgents={props.acpAgents}
          triggerAcpIcon={triggerAcpIcon}
          accountFollowsDefaults={props.accountFollowsDefaults}
          accountKept={props.accountKept}
          canSteer={props.canSteer}
          steering={steering}
          deliveryMode={deliveryMode}
          compare={props.compare}
          modeRefusals={modeRefusals}
          actionsRef={footerActionsRef}
        />
        )}
      </div>
    </div>
  )
}

type DeliveryMode = 'queue' | 'steer'

interface ComposerFooterActions {
  addFiles: () => void
  addFolder: () => void
  stashCurrent: () => void
  copyPromptLink: () => void
  openStash: () => void
  toggleStash: () => void
  sendClipboard: (target: ReturnType<typeof sendTargets>[number]) => void
  pasteClipboard: (source: ReturnType<typeof clipboardSources>[number]) => void
  changeMode: (mode: PermissionMode) => void
  changeInteractionMode: (mode: InteractionMode) => void
  refreshModeRefusals: () => void
  loadPickerRefusals?: (provider: ProviderInstance) => Promise<import('../../../packages/koko-client/src/types.ts').PickerRefusals>
  registerModelPicker: (open: () => void) => (() => void) | undefined
  openChange: (open: boolean) => void
  modelChange: (next: string, nextEffort?: string) => Promise<boolean>
  effortChange: (next: string) => Promise<boolean>
  providerChange: (next: ProviderInstance, choice?: { model?: string; effort?: string; pinAccount?: boolean }) => Promise<boolean>
  browseCatalog?: (next: ProviderInstance, force?: boolean) => Promise<ProviderStatus>
  reload: () => void
  accountChange?: (instance: string | null) => Promise<boolean>
  changeDelivery: (mode: DeliveryMode) => void
  submit: (override?: DeliveryMode) => void
  stop: () => void
}

const ComposerAdd = memo(function ComposerAdd({ machines, empty, readOnly, stashCount, actionsRef }: {
  machines: ReturnType<typeof useMachines>
  empty: boolean
  readOnly: boolean
  stashCount: number
  actionsRef: { current: ComposerFooterActions }
}) {
  const t = useTheme()
  const stashChord = useCommandChord('stash-draft')
  const clipboardSend = sendTargets(machines)
  const clipboardPaste = clipboardSources(machines)
  return (
  <PickerMenu
    testId="composer-plus"
    side="top"
    align="start"
    trigger={(open) => (
      <IconButton icon="plus" motion="add" label="Add" active={open} />
    )}
  >
    <PickerItem id="files" testId="add-files" icon={G.paperclip} motion="attachFiles" onSelect={() => actionsRef.current.addFiles()}>
      <Label color={t.text}>Add files</Label>
    </PickerItem>
    <PickerItem id="folder" testId="add-folder" icon={G.folder} motion="addFolder" onSelect={() => actionsRef.current.addFolder()}>
      <Label color={t.text}>Add folder…</Label>
    </PickerItem>
    <PickerItem id="stash" testId="stash-prompt" icon={A.stashPrompt} motion="stashPrompt" disabled={empty || readOnly} onSelect={() => actionsRef.current.stashCurrent()}>
      <Label color={t.text}>Stash prompt</Label>
      {stashChord && <Label color={muted(t, 0.6)} size={12}>{shortcutLabel(chordCaps(stashChord).join(''))}</Label>}
    </PickerItem>
    <PickerItem id="copy-prompt-link" testId="copy-prompt-link" icon={A.copyReference} motion="copyReference" disabled={empty || readOnly} onSelect={() => actionsRef.current.copyPromptLink()}>
      <Label color={t.text}>Copy prompt link</Label>
    </PickerItem>
    {stashCount > 0 && <PickerItem id="stash-list-open" testId="stash-list-open" icon={G.stash} motion="stashList" onSelect={() => actionsRef.current.openStash()}>
      <Label color={t.text}>{`Stashed prompts (${stashCount})`}</Label>
    </PickerItem>}
    {clipboardSend.length > 0 && <>
      <PickerLabel>Send clipboard to…</PickerLabel>
      {clipboardSend.map((target) => <PickerItem key={target.machineId} id={`clipboard-send-${target.machineId}`} testId={`clipboard-send-${target.machineId}`} onSelect={() => actionsRef.current.sendClipboard(target)}>
        <MachineBadge glyph={glyphOfMachine(target.machineId)} size={16} />
        <Label color={t.text}>{target.name}</Label>
      </PickerItem>)}
    </>}
    {clipboardPaste.length > 0 && <>
      <PickerLabel>Paste from…</PickerLabel>
      {clipboardPaste.map((source) => <PickerItem key={source.machineId} id={`clipboard-paste-${source.machineId}`} testId={`clipboard-paste-${source.machineId}`} disabled={readOnly} onSelect={() => actionsRef.current.pasteClipboard(source)}>
        <MachineBadge glyph={glyphOfMachine(source.machineId)} size={16} />
        <Label color={t.text}>{source.name}</Label>
      </PickerItem>)}
    </>}
  </PickerMenu>
  )
})

export const ComposerSubmit = memo(function ComposerSubmit({ chatOnly, stopping, showLabel, running, palConsultationsRunning, starting, sending, canSteer, steering, deliveryMode, canSend, disabledReason, advanceHint, compare, hasStop, actionsRef }: {
  chatOnly?: boolean
  running: boolean
  palConsultationsRunning?: boolean
  starting: boolean
  sending: boolean
  canSteer?: boolean
  steering: boolean
  deliveryMode: DeliveryMode
  canSend: boolean
  disabledReason: string | null
  advanceHint?: string
  compare?: ComposerViewProps['compare']
  hasStop: boolean
  stopping: boolean
  showLabel: boolean
  actionsRef: { current: ComposerFooterActions }
}) {
  const t = useTheme()
  const palSend = !!chatOnly && running && !starting && !stopping && (canSend || sending)
  const stopPalsIdle = !running && !!palConsultationsRunning && !starting && (!canSend || stopping) && !sending
  return <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
    {!chatOnly && running && canSteer !== undefined && (
      <RunningControls
        showLabel={showLabel}
        sending={sending}
        steering={steering}
        mode={deliveryMode}
        canSend={canSend}
        canSteer={!!canSteer}
        onModeChange={(m) => actionsRef.current.changeDelivery(m)}
        onSubmit={(steer) => actionsRef.current.submit(steer ? 'steer' : 'queue')}
      />
    )}
    {compare && compare.selected.length > 1 && (
      <Tip label={`${compare.selected.length} runs will start, each in its own worktree`}>
        <div testId="composer-compare-count" style={{ display: 'flex', alignItems: 'center', height: 22, paddingLeft: 7, paddingRight: 7, borderRadius: 11, backgroundColor: t.buttonSecondary, flexShrink: 0 }}>
          <Label color={t.text} size={12} weight={500}>{`×${compare.selected.length}`}</Label>
        </div>
      </Tip>
    )}
    <SendButton
      running={(running && !starting && !palSend) || stopPalsIdle}
      stopping={stopping}
      sending={sending || starting}
      canSend={canSend}
      steering={palSend ? false : steering}
      disabledReason={disabledReason}
      advanceHint={palSend ? undefined : advanceHint}
      onSubmit={() => actionsRef.current.submit(palSend ? 'queue' : undefined)}
      onStop={hasStop ? () => actionsRef.current.stop() : undefined}
    />
  </div>
})

const ComposerFooter = memo(function ComposerFooter({
  legacyControls,
  attached,
  fill,
  launch,
  empty,
  readOnly,
  attachmentToggle,
  stashCount,
  stashOpen,
  lockMode,
  allowModeReselect,
  mode,
  interactionMode,
  provider,
  providers,
  status,
  machinePicker,
  currentThreadId,
  chatKey,
  running,
  agentsOn,
  model,
  effort,
  current,
  triggerAccount,
  modelName,
  qualifier,
  traits,
  effortLabel,
  canPickModel,
  canPickProvider,
  canReload,
  hasBrowseCatalog,
  hasAccountChange,
  catalogLoading,
  changingModel,
  accounts,
  acpAgents,
  triggerAcpIcon,
  accountFollowsDefaults,
  accountKept,
  canSteer,
  steering,
  deliveryMode,
  compare,
  modeRefusals,
  actionsRef,
}: {
  legacyControls?: { add: ReactNode; submit: ReactNode }
  attached: boolean
  fill: string
  launch: boolean
  empty: boolean
  readOnly: boolean
  attachmentToggle?: ReactNode
  stashCount: number
  stashOpen: boolean
  lockMode?: boolean
  allowModeReselect?: boolean
  mode: PermissionMode
  interactionMode?: InteractionMode
  provider: ProviderInstance | null
  providers: ProviderStatus[]
  status: ProviderStatus | undefined
  machinePicker?: ReactNode
  currentThreadId?: string
  chatKey: string
  running: boolean
  agentsOn?: string
  model?: string | null
  effort?: string | null
  current: ProviderModel | undefined
  triggerAccount: AccountSummary | null
  modelName: string
  qualifier: string | null
  traits: ReturnType<typeof triggerTraits>
  effortLabel: string | null
  canPickModel: boolean
  canPickProvider: boolean
  canReload: boolean
  hasBrowseCatalog: boolean
  hasAccountChange: boolean
  catalogLoading: boolean
  changingModel: boolean
  accounts: AccountSummary[]
  acpAgents?: AcpAgentSummary[]
  triggerAcpIcon?: string
  accountFollowsDefaults?: boolean
  accountKept?: boolean
  canSteer?: boolean
  steering: boolean
  deliveryMode: DeliveryMode
  compare?: ComposerViewProps['compare']
  modeRefusals: import('../../../packages/koko-client/src/types.ts').PickerRefusals
  actionsRef: { current: ComposerFooterActions }
}) {
  const t = useTheme()
  const permission = <PermissionPicker locked={lockMode} allowReselect={allowModeReselect} mode={mode} kind={provider?.kind} status={status} refusals={modeRefusals} onOpenChange={(open) => open && actionsRef.current.refreshModeRefusals()} onChange={(m) => actionsRef.current.changeMode(m)} />
  const stash = (legacyControls || stashCount > 0) && (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
      <IconButton testId="stash-toggle" label={stashCount ? `Stashed prompts (${stashCount})` : 'Stashed prompts'} icon={G.stash} motion="stashList" active={stashOpen} onClick={() => actionsRef.current.toggleStash()} />
      {stashCount > 0 && <Label color={muted(t, 0.6)} size={11} weight={500}>{String(stashCount)}</Label>}
    </div>
  )
  // On renderers without edge fades, protect only the controls themselves.
  const backing = !legacyControls && currentThreadId && !composerFade ? t.surface : undefined
  return (
    <FooterRow style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: attached ? COMPOSER_RADIUS : 4, minHeight: 36, minWidth: 0, ...(legacyControls && { paddingLeft: 6, paddingRight: 6, paddingBottom: 10 }) }}>
      <div style={{ position: 'relative', display: 'flex', alignSelf: 'stretch', alignItems: 'center', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {attached && <EditorBottom size={COMPOSER_RADIUS} border={t.border} />}
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 1, minWidth: 0, paddingLeft: 6, paddingRight: 4, borderRadius: COMPOSER_RADIUS, backgroundColor: backing }}>
          {legacyControls?.add}
          {legacyControls && stash}
          {legacyControls && permission}
          {interactionMode !== undefined && (
            <InteractionPicker locked={lockMode} mode={interactionMode} onChange={(m) => actionsRef.current.changeInteractionMode(m)} />
          )}
          <FooterActivity />
          {!legacyControls && stash}
          {attachmentToggle}
          <ComposerShortcuts launch={launch} running={running} canSteer={!!canSteer} steer={deliveryMode === 'steer'} />
          {machinePicker}
        </div>
      </div>
      <div testId="composer-model-tab" style={{
        display: 'flex', position: 'relative', alignItems: 'center', justifyContent: 'flex-end',
        gap: 2, paddingLeft: attached ? 10 : 4, paddingRight: 6, minHeight: 36, minWidth: 0, flexShrink: 1,
        borderTopLeftRadius: attached ? 0 : COMPOSER_RADIUS, borderTopRightRadius: attached ? 0 : COMPOSER_RADIUS,
        borderBottomLeftRadius: COMPOSER_RADIUS, borderBottomRightRadius: COMPOSER_RADIUS,
        backgroundColor: attached ? fill : backing,
      }}>
        {attached && <ComposerJoint size={COMPOSER_RADIUS} fill={fill} border={t.border} />}
        {provider && <StatusGlyph provider={provider} draft={!currentThreadId} running={running} />}
        {!legacyControls && permission}
        {provider && (
          <ModelPicker
            chatKey={chatKey}
            provider={provider}
            providers={providers}
            {...(agentsOn ? { machineName: agentsOn } : {})}
            model={model}
            effort={effort}
            canPickModel={canPickModel}
            canPickProvider={canPickProvider}
            canReload={canReload}
            loading={catalogLoading}
            busy={changingModel}
            accounts={accounts}
            acpAgents={acpAgents}
            accountInstance={provider.instance}
            accountFollowsDefaults={accountFollowsDefaults}
            accountKept={accountKept}
            onAccountChange={hasAccountChange ? (instance) => actionsRef.current.accountChange!(instance) : undefined}
            loadRefusals={actionsRef.current.loadPickerRefusals}
            onRegisterOpen={(open) => actionsRef.current.registerModelPicker(open)}
            onOpenChange={(open) => actionsRef.current.openChange(open)}
            onModelChange={(next, nextEffort) => actionsRef.current.modelChange(next, nextEffort)}
            onEffortChange={(next) => actionsRef.current.effortChange(next)}
            onProviderChange={(next, choice) => actionsRef.current.providerChange(next, choice)}
            onBrowseCatalog={hasBrowseCatalog ? (next, force) => actionsRef.current.browseCatalog!(next, force) : undefined}
            onReload={() => actionsRef.current.reload()}
            compare={compare}
            lead={provider.kind === 'acp'
              ? (triggerAcpIcon ? <svg source={triggerAcpIcon} style={{ width: 14, height: 14, flexShrink: 0, color: t.text, pointerEvents: 'none' }} /> : undefined)
              : accountLead(provider.kind, triggerAccount)}
            accountTip={provider.kind === 'acp' && modelName === triggerAccount?.name ? undefined : triggerAccount?.name}
            label={() => (
              <ModelTriggerLabel
                model={modelName}
                qualifier={qualifier}
                fast={traits.fast}
                effort={(current?.display_name ?? model) && effortLabel ? formatEffort(effortLabel) : null}
                traits={traits.labels}
              />
            )}
          />
        )}
        {legacyControls?.submit}
      </div>
    </FooterRow>
  )
})

/**
 * One button for send, sending and stop, so the glyph can cross-swap (`IconSwap`: the arrow shrinks and blurs out while the
 * spinner or the stop square grows in). A keyboard send still swaps because it reports state, not navigation, and never delays input.
 */
export function SendButton({ running, stopping, sending, canSend, steering, disabledReason, advanceHint, onSubmit, onStop }: { running: boolean; stopping?: boolean; sending: boolean; canSend: boolean; steering: boolean; disabledReason?: string | null; advanceHint?: string; onSubmit: () => void; onStop?: () => void }) {
  const steerChord = useCommandChord('steer-or-send-and-advance')
  const c = useControls()
  const inactive = !running && !sending && !canSend
  const tone = running ? 'destructive' : inactive ? 'disabled' : 'send'
  const colors = c[tone]
  const glyph = colors.fg
  const label = stopping ? 'Stopping…' : running ? 'Stop generation' : disabledReason ?? (steering ? (steerChord ? `Steer now ${chordCaps(steerChord).join('')}` : 'Steer now') : advanceHint ? `Send ↵ · ${advanceHint}` : 'Send ↵')
  return (
    <Tip label={label}>
      <RoundButton tone={tone} fill={colors.bg} motion={running ? 'stopGeneration' : 'send'} testId={running ? 'stop' : 'send'} ariaLabel={label} disabled={stopping || (running ? false : !canSend)} onClick={running ? onStop : onSubmit}>
        {/* `IconSwap` arrow ↔ spinner while sending or stopping, arrow ↔ stop square while the thread runs; the spinner is the busy ring. */}
        <SwapOnChange kind="icon" active={stopping ? 'stopping' : running ? 'stop' : sending ? 'sending' : 'send'} style={{ width: 20, height: 20 }}>
          {stopping || sending ? <Spinner size={16} color={glyph} label={stopping ? 'Stopping' : 'Sending'} /> : running ? <Icon set="current" source={G.stopOutline} size={16} color={glyph} /> : <Icon set="current" name="send" size={20} color={glyph} />}
        </SwapOnChange>
      </RoundButton>
    </Tip>
  )
}

function RoundButton({ children, tone, fill, motion, disabled, onClick, onMouseEnter, onMouseLeave, onMouseDown, onFocus, onBlur, onKeyDown, testId, ariaLabel }: {
  children: ReactNode
  tone: 'destructive' | 'disabled' | 'send'
  motion: IconMotion
  disabled?: boolean
  fill: string
  onClick?: () => void
  /** The tooltip trigger's handlers (`Tip` clones them onto its child). */
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  onMouseDown?: () => void
  onFocus?: () => void
  onBlur?: () => void
  onKeyDown?: (event: { key?: string }) => void
  testId: string
  ariaLabel?: string
}) {
  const c = useControls()
  const iconMotionTransform = useIconMotion()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  // `surfaceMode === "split" && "!size-7"`: 28px in a split pane.
  const size = usePaneCompact() ? 28 : 30
  const fillTransition = { duration: DURATION.quick, ease: [...EASE.out] as [number, number, number, number] }
  const fillLayer = (key: 'disabled' | 'destructive' | 'send') => (
    <div
      key={key}
      paintTransform={{ initial: false, animate: { opacity: tone === key ? 1 : 0 }, transition: fillTransition, retain: true }}
      style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, borderRadius: size / 2, backgroundColor: c[key].bg, pointerEvents: 'none' }}
    />
  )
  return (
    <div
      testId={testId}
      role="button"
      aria-label={ariaLabel}
      aria-disabled={disabled}
      onClick={disabled ? undefined : onClick}
      onMouseEnter={() => { setHover(true); onMouseEnter?.() }}
      onMouseLeave={() => { setHover(false); onMouseLeave?.() }}
      onMouseDown={onMouseDown}
      onFocus={() => { setFocused(true); onFocus?.() }}
      onBlur={() => { setFocused(false); onBlur?.() }}
      onKeyDown={onKeyDown}
      paintTransform={iconMotionTransform && hoverPressTransform(hover && !disabled, !disabled)}
      style={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: size / 2,
        flexShrink: 0,
        backgroundColor: PATCHED_NATIVE ? undefined : fill,
        cursor: disabled ? 'default' : 'pointer',
        ...(disabled ? {} : { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }),
      }}
    >
      {PATCHED_NATIVE && fillLayer('disabled')}
      {PATCHED_NATIVE && fillLayer('destructive')}
      {PATCHED_NATIVE && fillLayer('send')}
      <div paintTransform={iconMotionTransform?.(motion, !disabled && (hover || focused))} style={{ display: 'flex', flexShrink: 0, pointerEvents: 'none' }}>{children}</div>
    </div>
  )
}

/** Image tiles and file cards above the editor (`Composer.tsx:1143-1171`). */
export function Attachments({ items, collapsed, noticeIds, uploading, moving, onRemove, onSaveText, onPreviewClose, tileNodes, onReattach, textPreviewId, onTextPreviewId, onPreviewPdf }: { items: Attachment[]; collapsed?: boolean; noticeIds?: ReadonlySet<string>; uploading: number; moving?: ReadonlySet<string>; onRemove: (a: Attachment) => void; onSaveText?: (attachment: Attachment, text: string) => Promise<void>; onPreviewClose?: () => void; tileNodes?: Map<string, PublicInstance>; onReattach?: (a: Attachment) => void; textPreviewId?: string | null; onTextPreviewId?: (id: string | null) => void; onPreviewPdf?: (a: Attachment) => void }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  // A clicked image tile morphs into the shared preview out of the tile's rect (`motion/ImageMorph.tsx`); the tile hides while its
  // image is away.
  const tiles = useRef(new Map<string, PublicInstance>())
  const [expanded, setExpanded] = useState<{ id: string; from: MorphSource | null } | null>(null)
  const tileSource = (id: string): MorphSource | null => {
    const node = tiles.current.get(id)
    const box = node ? renderer.getElementBounds?.(node.id) : null
    // The image paints inside the tile's 1px border, cropped to fill it, with the inner radius.
    return box ? { rect: { x: box.x + 1, y: box.y + 1, width: box.width - 2, height: box.height - 2 }, radius: 11, fit: 'cover' } : null
  }
  const open = expanded ? items.find(a => a.id === expanded.id) : undefined
  // The previewed attachment left (a send cleared the tray, the draft switched): forget it, or its tile would stay hidden
  // and the preview reopen from a stale rect if the same attachment comes back.
  useEffect(() => { if (expanded && !open) setExpanded(null) }, [expanded, open])
  // GPUIX delivers a click to the × and to the tile under it, so a click on a tile's × never opens the preview. Decided by
  // where the click is, not by a flag from the press: a press on the × released elsewhere has no click to clear one, and
  // the flag swallowed the next click on that tile.
  const removes = useRef(new Map<string, PublicInstance>())
  const onRemoveButton = (id: string, e: { x?: number; y?: number }) => {
    const node = removes.current.get(id), box = node ? renderer.getElementBounds?.(node.id) : null
    return !!box && e.x !== undefined && e.y !== undefined && e.x >= box.x && e.x < box.x + box.width && e.y >= box.y && e.y < box.y + box.height
  }
  const openPreview = (id: string, from: MorphSource | null) => setExpanded({ id, from })
  // A text attachment's card or inline chip opens its text preview; the × still only removes (the same guard as image tiles).
  const [ownTextPreviewId, setOwnTextPreviewId] = useState<string | null>(null)
  const previewId = textPreviewId !== undefined ? textPreviewId : ownTextPreviewId
  const setPreviewId = onTextPreviewId ?? setOwnTextPreviewId
  const textPreview = previewId ? items.find(a => a.id === previewId) : undefined
  const editable = textPreview && !textPreview.stale && !moving?.has(textPreview.id) && onSaveText
  const closePreview = () => { setPreviewId(null); onPreviewClose?.() }
  useEffect(() => { if (previewId && !textPreview) setPreviewId(null) }, [previewId, textPreview, setPreviewId])
  const away = expanded?.from && PATCHED_NATIVE && !REDUCED_MOTION ? expanded.id : null
  const elevated = t.v('--color-background-elevated-secondary')
  // Only the ✕ removal leaves with an exit; sending clears the tray at once.
  const removed = useRef(new Set<string>())
  const tilesToShow = useMemo(() => noticeIds?.size ? items.filter(a => !noticeIds.has(a.id)) : items, [items, noticeIds])
  const [entries, gone] = useLeavingList(tilesToShow, (id) => removed.current.delete(id))
  const remove = (a: Attachment) => { removed.current.add(a.id); onRemove(a) }
  if ((collapsed || (!entries.length && uploading <= 0)) && !textPreview) return null
  return (
    <>
    {!collapsed && <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, flexShrink: 0, marginBottom: 8 }}>
      {entries.map(({ item: a, leaving }) => (
        // `t-pop` on each tile (`Composer.tsx:1147`); removing one shrinks and fades it out (the neighbours close up after).
        <Presence key={a.id} show={!leaving} exit={{ to: { opacity: 0, scale: 0.85 }, duration: 0.15 }} onGone={() => gone(a.id)} style={{ flexShrink: 0 }}>
        <Pop>
          {a.media_type.startsWith('image/') ? (
            <div
              ref={(node) => { if (node) { tiles.current.set(a.id, node); tileNodes?.set(a.id, node) } else { tiles.current.delete(a.id); tileNodes?.delete(a.id) } }}
              testId={`attachment-${a.label}`}
              role="button"
              tabIndex={0}
              aria-label={a.stale ? `Re-attach ${a.name} (upload expired)` : `Preview ${a.name}`}
              onClick={(e: { x?: number; y?: number }) => { if (onRemoveButton(a.id, e)) return; if (a.stale) onReattach?.(a); else openPreview(a.id, tileSource(a.id)) }}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { if (a.stale) onReattach?.(a); else openPreview(a.id, null) } }}
              style={{ position: 'relative', width: 64, height: 64, flexShrink: 0, borderRadius: 12, borderWidth: 1, borderColor: a.stale ? t.red : t.borderLight, backgroundColor: elevated, overflow: 'hidden', cursor: 'pointer', opacity: moving?.has(a.id) ? 0.5 : 1 }}
            >
              <img src={a.path} objectFit="cover" style={{ width: 62, height: 62, borderRadius: 11, pointerEvents: 'none', opacity: away === a.id ? 0 : 1 }} />
              <div style={{ position: 'absolute', left: 4, bottom: 4, paddingLeft: 4, paddingRight: 4, borderRadius: 6, backgroundColor: a.stale ? t.red : 'rgba(0, 0, 0, 0.55)' }}>
                <Label color="#ffffff" size={10} lineHeight={16} weight={500}>{a.stale ? 'expired · re-attach' : `@${a.label}`}</Label>
              </div>
              <RemoveButton testId={`remove-attachment-${a.label}`} nodeRef={(node) => { if (node) removes.current.set(a.id, node); else removes.current.delete(a.id) }} onClick={() => remove(a)} />
            </div>
          ) : (
            <div
              testId={`attachment-${a.label}`}
              {...(!a.stale && (isTextAttachment(a.name, a.media_type) || (!!onPreviewPdf && isPdfAttachment(a.name, a.media_type) && (!!a.asset || (!!a.path && !a.path.startsWith('data:'))))) ? {
                role: 'button',
                tabIndex: 0,
                'aria-label': `Preview ${a.name}`,
                onClick: (e: { x?: number; y?: number }) => { if (onRemoveButton(a.id, e)) return; if (onPreviewPdf && isPdfAttachment(a.name, a.media_type)) onPreviewPdf(a); else setPreviewId(a.id) },
                onKeyDown: (e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') { if (onPreviewPdf && isPdfAttachment(a.name, a.media_type)) onPreviewPdf(a); else setPreviewId(a.id) } },
              } : {})}
              style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                height: a.stale ? undefined : 56,
                minHeight: 56,
                width: 240,
                paddingTop: 8,
                paddingBottom: 8,
                paddingLeft: 8,
                paddingRight: 32,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: a.stale ? t.red : t.borderLight,
                backgroundColor: t.buttonSecondary,
                hover: { borderColor: a.stale ? t.red : t.textTertiary, backgroundColor: t.buttonSecondaryHover },
                cursor: !a.stale && (isTextAttachment(a.name, a.media_type) || (!!onPreviewPdf && isPdfAttachment(a.name, a.media_type) && (!!a.asset || (!!a.path && !a.path.startsWith('data:'))))) ? 'pointer' : undefined,
                // Dimmed while it uploads again to the machine the chat moved to, beside "Uploading…".
                opacity: moving?.has(a.id) ? 0.5 : 1,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, flexShrink: 0 }}>
                <Icon source={a.stale ? G.refresh : G.file} size={18} color={a.stale ? t.red : t.textSecondary} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2, minWidth: 0, flexGrow: 1 }}>
                <Label color={t.text} size={13} weight={500} lineHeight={16} truncate>
                  {attachmentView(a).title}
                </Label>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <Label color={t.textSecondary} size={11} weight={500} lineHeight={14}>{`@${a.label}`}</Label>
                  {!a.stale && <Label color={t.textSecondary} size={11} lineHeight={14} truncate>{formatBytes(a.size)}</Label>}
                  {a.stale && <Label color={t.red} size={11} weight={500} lineHeight={14}>Upload expired</Label>}
                </div>
                {a.stale && onReattach && <Button variant="ghost" size="sm" testId={`reattach-${a.label}`} onClick={() => onReattach(a)}>Re-attach</Button>}
              </div>
              <RemoveButton testId={`remove-attachment-${a.label}`} nodeRef={(node) => { if (node) removes.current.set(a.id, node); else removes.current.delete(a.id) }} onClick={() => remove(a)} />
            </div>
          )}
        </Pop>
        </Presence>
      ))}
      {uploading > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, height: 40, borderWidth: 1, borderColor: t.borderLight, borderRadius: 12 }}>
          <Working mark="upload" size={12} label="Uploading" />
        </div>
      )}
      {open && expanded && <ImageViewer key={open.id} testId="attachment-lightbox" src={open.path} label={open.name} from={expanded.from} source={() => tileSource(open.id)} onClose={() => { setExpanded(null); onPreviewClose?.() }} />}
    </div>}
      {textPreview?.media_type.startsWith('image/') ? (
        <ImageViewer testId="attachment-lightbox" src={textPreview.path} label={textPreview.name} from={null} source={() => tileSource(textPreview.id)} onClose={closePreview} />
      ) : textPreview && (
        <AttachmentTextPreview key={textPreview.id} assetId={textPreview.asset ?? textPreview.id}
          name={attachmentView(textPreview).title} size={textPreview.size} machineId={textPreview.machine || undefined}
          paste={editable ? textPreview.path : undefined}
          onSave={editable ? text => editable(textPreview, text) : undefined} onClose={closePreview} />
      )}
    </>
  )
}

/** A 20px ink disc with a 12px ×, top-right. */
function RemoveButton({ onClick, nodeRef, testId }: { onClick: () => void; nodeRef?: (node: PublicInstance | null) => void; testId?: string }) {
  const t = useTheme()
  return (
    <div
      ref={nodeRef}
      testId={testId}
      onClick={onClick}
      style={{
        position: 'absolute',
        top: 4,
        right: 4,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 20,
        height: 20,
        borderRadius: 10,
        cursor: 'pointer',
        backgroundColor: ink(t, 0.8),
        hover: { backgroundColor: t.text },
      }}
    >
      <Icon source={G.x} size={12} color={t.surface} />
    </div>
  )
}
