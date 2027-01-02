import type { GroupChoice } from '../groups/tray.ts'
import {readAccounts} from '../requests/accounts.ts'
import { createProviderFollowUp, followProviderRefresh, type ProviderFollowUp } from '../../../../packages/koko-client/src/providerFollowUp.ts'
import { load, save } from '../shell/persist.ts'
import { addPending, pendingFor, removePending, updatePending, type PendingSend } from './pending.ts'
import { asSendFailure, sendFailure } from './failure.ts'
import { threadCatalogKey } from './modelName.ts'
import { newChats } from './newChats.ts'
import { queueSend, readBeforeQueue, watchOutbox } from './outbox.ts'
import { createHeldChats, MissingAttachmentError } from './heldChat.ts'
import { exceedsQueuedAttachmentLimit, isQueuedAttachmentRefusal } from '../../../../packages/koko-client/src/attachmentBudget.ts'
import { machineLive } from '../machines/away.ts'
import { observeSteerFeedback, steerPreview, type SteerFeedbackCopy, type SteerObservation, type SteerOutcome } from './steerFeedback.ts'
import type { NewChatCreate, QueuedCreate } from '../../../../packages/koko-client/src/newChat.ts'
import { queuedCreate, type MachineChoice } from '../../../../packages/koko-client/src/machineTarget.ts'
import { applyQueueMove, queueMoveAnchor, type QueueMoveDirection } from '../../../../packages/koko-client/src/queueMove.ts'
import { previousQueuedId } from '../../../../packages/koko-client/src/queueMerge.ts'
import { queueHoldMayChange } from '../../../../packages/koko-client/src/queueHold.ts'
import { OfflineError } from '../../../../packages/koko-client/src/machines.ts'
import { ConnectionClosedError, isOutcomeUnknown } from '../../../../packages/koko-client/src/client.ts'
import { isSteerTurnEnded, runningTurnId } from '../../../../packages/koko-client/src/steering.ts'
import { uploadMediaType } from '../../../../packages/koko-client/src/mediaTypes.ts'
import { TEXT_PREVIEW_BYTES, textPreviewRange } from '../../../../packages/koko-client/src/textPreview.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { NO_REFUSALS } from '../../../../packages/koko-client/src/pickerRefusals.ts'
import { ACP_AGENTS_FEATURE, PAL_QUEUE_JOIN_FEATURE, QUEUE_EDIT_LOCK_FEATURE, QUEUE_PAUSE_FEATURE, type AcpAgentSummary, type PickerRefusals } from '../../../../packages/koko-client/src/types.ts'
import { extractPalMentions } from '../../../../packages/koko-client/src/composerTokens.ts'
import { palMentionPart } from '../../../../packages/koko-client/src/userInput.ts'
import { recordPalMentions } from '../pals/store.ts'
import { focusThreadComposer } from './focus.ts'
import { QueuedEditHolds } from './queuedEditHold.ts'
import { fingerprintQueuedParts } from './queuedEdit.ts'
// Composer data and actions: the agent catalog, settings and accounts, the open
// thread's next-message target, queued follow-ups, and the home screen's draft
// choices. Every RPC here is the one the desktop uses (`state/rpc.ts`,
// `views/Thread.tsx`, `views/Draft.tsx`), so behaviour stays in step.
//
// The desktop keeps draft choices, favorites and recents in localStorage; here
// they live for the session only.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { useRef, useSyncExternalStore } from 'react'
import { clientFor, machineHub } from '../machines/index.ts'
import { localClient, seenThrough, threadClient, projectClient, machineOfThreadId, ownProjectId, getState, refreshLists, selectPaneThread, getFocusedPaneId, getPane, getPaneIds, getPaneState, setPane, usePaneAccess, useApp, onThreadEvent, onThreadClosed, threadShownInPane } from '../state.ts'
import { recordProjectUse } from '../draft/recentProjects.ts'
import type { MentionPart } from '../../../../packages/koko-client/src/userInput.ts'
import type { QuestionDraftAttachment } from '../../../../packages/koko-client/src/questionDrafts.ts'
import type {
  AccountSummary,
  GitBranchesResult,
  InteractionMode,
  PermissionMode,
  ProjectId,
  ProviderInstance,
  ProviderKind,
  ProviderStatus,
  QueueHold,
  QueuedMessage,
  Settings,
  Thread,
  MachineId,
  ThreadId,
  ThreadsCreateParams,
  QuotedFrom,
  ThreadTargetState,
  UserMessage,
  ContentPart,
} from '../../../../packages/koko-client/src/types.ts'
import type { DraftReferences } from './Completion.tsx'
import type { CompareSelection } from './compare.ts'
import type { Quote } from './quotes.ts'
import type { RootsChoice } from '../../../../packages/koko-client/src/projectRoots.ts'
import type { FavoriteModel } from '../../../../packages/koko-client/src/models.ts'
import { gpuixCacheDir } from '../platform/os.ts'

export interface DraftChoices {
  /** `null` follows `settings.default_permission_mode`. */
  mode: PermissionMode | null
  /** Interaction mode the new chat starts in (#111); absent is `default`. */
  interactionMode?: InteractionMode
  provider: (ProviderInstance & { pinAccount?: boolean }) | null
  models: Partial<Record<string, { model?: string; effort?: string }>>
  /** `undefined` is the last-used project (`draft/recentProjects.ts`); `null` is Free chat. */
  projectId: ProjectId | null | undefined
  worktree: boolean | null
  /** Group projects: the members and per-member branches of the new chat (`groups/tray.ts`), for one project. */
  group?: GroupChoice | null
  /** The project folders the new chat gets (`projectRoots.ts`), for one project; absent is every folder (#997). */
  roots?: RootsChoice | null
  /** Source member path → target member path, keyed by logical project, source project id and target machine. */
  groupPaths?: Record<string, Record<string, string>>
  /** The machine a new chat starts on, by logical project (`composer/machineTarget.ts`): the pick, and the last machine used.
   *  A missing entry follows the default (the machine you are at). */
  machines?: Record<string, MachineId>
  /** A machine picked by hand for this draft, by logical project: it wins over balancing until the chat is sent. */
  machineManual?: Record<string, MachineId>
  /** The selection this new chat was started from (#290), recorded on the thread at create. One chat only:
   *  never saved as a standing choice, cleared once the chat is sent. */
  quotedFrom?: QuotedFrom | null
  /** The model-comparison routes picked by shift-clicking models (#42). Part of the draft: moving the
   *  draft to another machine's project keeps the set (routes resolve there at send), and a sent
   *  comparison clears it like `quotedFrom`. One route or none is an ordinary send. */
  compare?: CompareSelection[] | null
}

/** What the composer reads from another machine: its agents, accounts and settings (the local ones are `ComposerData`'s own). */
export interface RemoteLists {
  providers: ProviderStatus[]
  accounts: AccountSummary[]
  acpAgents: AcpAgentSummary[]
  settings: Settings | null
  loading: boolean
  /** The machine answered once; until then the lists are empty, not "no agents". */
  loaded: boolean
}

export interface ComposerData {
  providers: ProviderStatus[]
  providersLoading: boolean
  settings: Settings | null
  accounts: AccountSummary[]
  acpAgents: AcpAgentSummary[]
  target: { threadId: ThreadId; state: ThreadTargetState } | null
  /** Per-account model catalog of the open thread's target (`providers.accounts.catalog`). */
  catalog: { key: string; status: ProviderStatus } | null
  catalogLoading: string | null
  /** Bumped when every catalog must be read again (Cursor finished updating its SDK). */
  catalogEpoch: number
  queued: Record<ThreadId, QueuedMessage[]>
  /** Each thread's paused queue, as the daemon last reported it (`queue.list`
   * holds): the latest turn stopped, failed, or hit a usage limit and the
   * follow-ups wait for Resume. Absent means not paused. */
  queuedHolds: Record<ThreadId, QueueHold>
  /** The queued follow-up each thread's composer is editing, if any: a merge
   * touching it would fold under the edit, so merge actions wait for it. */
  queuedEditing: Record<ThreadId, string>
  /** The branches of a project's checkout; `machineId` is unset for the machine the user is at. `fetching` while the remotes are fetched. */
  branches: { projectId: ProjectId; machineId?: MachineId | undefined; result: GitBranchesResult; fetching?: boolean; failed?: boolean } | null
  draft: DraftChoices
  favorites: FavoriteModel[]
  recents: Record<string, string[]>
  remote: Record<MachineId, RemoteLists>
}

const initialData: ComposerData = {
  providers: [],
  providersLoading: false,
  settings: null,
  accounts: [],
  acpAgents: [],
  target: null,
  catalog: null,
  catalogLoading: null,
  catalogEpoch: 0,
  queued: {},
  queuedHolds: {},
  queuedEditing: {},
  branches: null,
  draft: { mode: null, provider: null, models: {}, projectId: undefined, worktree: null, group: null },
  favorites: [],
  recents: {},
  remote: {},
}
let data: ComposerData = { ...initialData, ...load<Partial<Pick<ComposerData, 'draft' | 'favorites' | 'recents'>>>('koko.composer.choices', {}) }
const targets = new Map<string, NonNullable<ComposerData['target']>>()
const catalogs = new Map<string, NonNullable<ComposerData['catalog']>>()
const catalogLoads = new Map<string, string>()
const paneDrafts = new Map<string, DraftChoices>()
const listeners = new Set<() => void>()
/** Module-level so `useSyncExternalStore` keeps one subscription per component: an inline closure is a new function each
 *  render, which React treats as a new store and unsubscribes and resubscribes on every render. */
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
type ScopedCache = { draft: DraftChoices; target: ComposerData['target']; catalog: ComposerData['catalog']; catalogLoading: ComposerData['catalogLoading']; result: ComposerData }
const scopedCache = new WeakMap<ComposerData, Map<string, ScopedCache>>()
function scopedData(paneId: string, threadId: string | null): ComposerData {
  if (!paneDrafts.has(paneId)) paneDrafts.set(paneId, data.draft)
  const draft = paneDrafts.get(paneId) ?? data.draft
  const target = threadId ? targets.get(threadId) ?? (data.target?.threadId === threadId ? data.target : null) : null
  const catalog = threadId ? catalogs.get(threadId) ?? null : null
  const catalogLoading = threadId ? catalogLoads.get(threadId) ?? null : null
  const key = `${paneId}\0${threadId ?? ''}`
  let byKey = scopedCache.get(data)
  if (!byKey) scopedCache.set(data, byKey = new Map())
  const hit = byKey.get(key)
  if (hit && hit.draft === draft && hit.target === target && hit.catalog === catalog && hit.catalogLoading === catalogLoading) return hit.result
  const result: ComposerData = { ...data, draft, target, catalog, catalogLoading }
  if (byKey.size >= 64) byKey.clear()
  byKey.set(key, { draft, target, catalog, catalogLoading, result })
  return result
}

export function patch(next: Partial<ComposerData> | ((d: ComposerData) => Partial<ComposerData>)) {
  const previous = data
  data = { ...data, ...(typeof next === 'function' ? next(data) : next) }
  if (data.target) { targets.set(data.target.threadId, data.target); if (targets.size > 100) targets.delete(targets.keys().next().value!) }
  if (data.draft !== previous.draft || data.favorites !== previous.favorites || data.recents !== previous.recents) {
    save('koko.composer.choices', { draft: savedDraft(data.draft), favorites: data.favorites, recents: data.recents })
  }
  for (const l of listeners) l()
}

/** What survives a restart: a group chat's repositories and branches, and a quoted selection's source, are
 *  picked for one chat, never remembered for the next. Comparison routes survive too: they are the
 *  draft's own state until it sends. */
const savedDraft = ({ group: _group, quotedFrom: _quotedFrom, ...draft }: DraftChoices): DraftChoices => draft

// A branch pick belongs to this pane's draft entry. It must never become a default for another chat.
export function patchDraft({ baseBranch, ...next }: Partial<DraftChoices> & { baseBranch?: string | null }, paneId = getFocusedPaneId()) {
  const draft = { ...(paneDrafts.get(paneId) ?? data.draft), ...next }
  paneDrafts.set(paneId, draft)
  if ('projectId' in next) {
    const pane = getPane(paneId)
    if (pane) setPane(paneId, { draft: { ...pane.draft, projectId: next.projectId ?? undefined, baseBranch: baseBranch ?? undefined }, generation: pane.generation + 1 })
  } else if (baseBranch !== undefined) {
    const pane = getPane(paneId)
    if (pane && pane.draft.baseBranch !== (baseBranch ?? undefined)) setPane(paneId, { draft: { ...pane.draft, baseBranch: baseBranch ?? undefined } })
  }
  if (paneDrafts.size > 100) paneDrafts.delete(paneDrafts.keys().next().value!)
  // Keep the last choices as the defaults for future panes and legacy callers.
  patch({ draft })
}

export const getData = (paneId = getFocusedPaneId()) => scopedData(paneId, getPaneState(paneId).selectedId)

export function useComposer<T>(select: (d: ComposerData) => T): T {
  const pane = usePaneAccess()
  const threadId = useApp(s => s.selectedId)
  const frozen = useRef<ComposerData | null>(null)
  if (!pane.frozen) frozen.current = scopedData(pane.id, threadId)
  else if (!frozen.current) frozen.current = scopedData(pane.id, threadId)
  return useSyncExternalStore(
    subscribe,
    () => select(pane.frozen ? frozen.current! : scopedData(pane.id, threadId)),
  )
}

function need(client: ReturnType<typeof localClient>) {
  if (!client) throw new Error('Start kokod, then reopen this window')
  return client
}
/** The client of the machine that owns the thread. Pass `machineId` when the thread is not listed (a child another machine runs), else the owner is guessed from the id. */
function rpc(threadId?: ThreadId, machineId?: string) { return need(threadId ? threadClient(threadId, machineId) : localClient()) }


// ---- catalog, settings, accounts ----

let loadedFor: unknown = null

function readAcpAgents(client: KokoClient, probe: boolean): Promise<AcpAgentSummary[] | null> {
  if (client.info?.features && !client.info.features.includes(ACP_AGENTS_FEATURE)) return Promise.resolve(null)
  return client.call('acp.agents.list', { probe }).then((r) => r.agents, () => null)
}

/** Load what the composer reads, once per connection. */
export function ensureLoaded() {
  const client = localClient()
  if (!client || client === loadedFor || getState().status !== 'open') return
  loadedFor = client
  // Sends waiting in this machine's outbox for a machine that is away (`composer/outbox.ts`).
  watchOutbox(client, () => localClient() === client)
  client.onNotification('settings.changed', (params) => {
    if (localClient() !== client) return
    const settings = (params as { settings?: Settings } | null)?.settings
    if (settings && client === localClient()) patch({ settings })
    void loadProviders(false).catch(() => {})
    void readAcpAgents(client, false).then((acpAgents) => { if (acpAgents && localClient() === client) patch({ acpAgents }) })
  })
  // Like the desktop's provider cache: paint the last catalog at once, since
  // `providers.list` probes every agent CLI and can take seconds.
  const cached = readProviderCache(providerCacheKey(client))
  if (cached && !data.providers.length) patch({ providers: cached })
  void loadProviders(false).catch(() => {})
  void client.call('settings.get', {}).then((settings) => { if (localClient() === client) patch({ settings }) }).catch(() => {})
  void readAccounts(client)
    .then((r) => { if (localClient() === client) patch({ accounts: r.accounts }) })
    .catch(() => {})
  void readAcpAgents(client, false).then((acpAgents) => { if (acpAgents && localClient() === client) patch({ acpAgents }) })
}

/** Read the account list again (an account was added, changed or removed elsewhere, e.g. Settings). */
export function refreshComposerAccounts(accounts?: AccountSummary[]) {
  const client = localClient()
  if (!client) return Promise.resolve()
  if (accounts) { patch({ accounts }); return Promise.resolve() }
  return readAccounts(client).then((r) => { if (localClient() === client) patch({ accounts: r.accounts }) }).catch(() => {})
}

/** Reuse the account sheet's post-login read without probing the machine's agents again. */
export function refreshRemoteComposerAccounts(machineId: MachineId, accounts: AccountSummary[]) {
  const lists = data.remote[machineId]
  if (lists) patch({ remote: { ...data.remote, [machineId]: { ...lists, accounts } } })
}

/** Cursor's SDK update finished: read the provider list again and let the open composers fetch their catalogs anew. */
export function reloadComposerCatalogs() {
  if (!localClient()) return
  for (const [id, entry] of catalogs) if (entry.key.includes(':cursor:')) catalogs.delete(id)
  patch((d) => ({ catalog: d.catalog?.key.includes(':cursor:') ? null : d.catalog, catalogEpoch: d.catalogEpoch + 1 }))
  void loadProviders(true).catch(() => {})
}

let providerLoad: Promise<ProviderStatus[]> | null = null
/** Re-reads that converge a seeded catalog answer (#478) to the fresh one. */
const providerFollowUp = createProviderFollowUp()
export function loadProviders(force: boolean, projectId?: ProjectId): Promise<ProviderStatus[]> {
  if (providerLoad && !force) return providerLoad
  patch({ providersLoading: true })
  const owner = () => projectId ? projectClient(projectId) : localClient(), client = need(owner())
  if (!projectId) {
    void readAcpAgents(client, force).then((acpAgents) => {
      if (acpAgents && owner() === client) patch({ acpAgents })
    })
  }
  const request = client
    .call('providers.list', { ...(projectId ? { project_id: projectId } : {}), ...(force ? { force_refresh: true } : {}) })
    .then((r) => {
      if (owner() !== client) return r.providers
      patch({ providers: r.providers })
      if (!projectId) writeProviderCache(providerCacheKey(client), r.providers)
      followProviderRefresh(providerFollowUp, r.refreshing, () => void loadProviders(false, projectId).catch(() => {}))
      return r.providers
    })
    .finally(() => {
      if (owner() !== client) return
      if (providerLoad === request) providerLoad = null
      patch({ providersLoading: false })
    })
  providerLoad = request
  return request
}

const CACHE_DIR = gpuixCacheDir('cache')
const cacheFile = (key: string) => path.join(CACHE_DIR, `providers-${key.replace(/[^a-z0-9]+/gi, '_')}.json`)

/** One catalog per machine, by its id: another machine's client has no address (ADE-109), and a tunnel's address changes. */
export function providerCacheKey(client: Pick<KokoClient, 'info' | 'endpoint'>): string | null {
  const id = client.info?.machine_id ?? client.info?.environment_id ?? client.endpoint.environmentId
  return id ? `machine-${id}` : null
}

function readProviderCache(key: string | null): ProviderStatus[] | null {
  if (!key) return null
  try {
    return JSON.parse(readFileSync(cacheFile(key), 'utf8')) as ProviderStatus[]
  } catch {
    return null
  }
}

function writeProviderCache(key: string | null, providers: ProviderStatus[]) {
  if (!key) return
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(cacheFile(key), JSON.stringify(providers))
  } catch {
    // A cache miss only costs the first paint.
  }
}

/** A machine's agents, accounts and settings, for a composer that starts a chat there or shows a thread it owns. One load per
 *  machine at a time; `force` probes the agent CLIs again. A machine that cannot be reached keeps what it last answered. */
const remoteLoads = new Map<MachineId, Promise<void>>()
const remoteFollowUps = new Map<MachineId, ProviderFollowUp>()
export function loadMachineLists(machineId: MachineId, force = false, projectId?: ProjectId): Promise<void> {
  const running = remoteLoads.get(machineId)
  if (running && !force) return running
  const empty: RemoteLists = { providers: [], accounts: [], acpAgents: [], settings: null, loading: false, loaded: false }
  const set = (next: Partial<RemoteLists>) => patch((d) => ({ remote: { ...d.remote, [machineId]: { ...empty, ...d.remote[machineId], ...next } } }))
  let owner: ReturnType<typeof clientFor>
  try { owner = clientFor(machineId) } catch { set({ loading: false }); return Promise.resolve() }
  set({ loading: true })
  void readAcpAgents(owner, force).then((acpAgents) => { if (acpAgents) set({ acpAgents }) })
  const load = Promise.all([
    owner.call('providers.list', { ...(projectId ? { project_id: projectId } : {}), ...(force ? { force_refresh: true } : {}) }),
    readAccounts(owner),
    owner.call('settings.get', {}),
  ]).then(([providers, accounts, settings]) => {
    set({ providers: providers.providers, accounts: accounts.accounts, settings, loading: false, loaded: true })
    let followUp = remoteFollowUps.get(machineId)
    if (!followUp) { followUp = createProviderFollowUp(); remoteFollowUps.set(machineId, followUp) }
    followProviderRefresh(followUp, providers.refreshing, () => void loadMachineLists(machineId, false, projectId))
  })
    .catch(() => set({ loading: false }))
    .finally(() => { if (remoteLoads.get(machineId) === load) remoteLoads.delete(machineId) })
  remoteLoads.set(machineId, load)
  return load
}

// ---- the open thread's next-message target ----

const targetSeq = new Map<string, number>()
export async function loadTarget(threadId: ThreadId, machineId?: string) {
  // A new chat the daemon has not made yet has no target; its composer loads it once the thread exists.
  if (newChats.uncreated(threadId)) return
  const client = rpc(threadId, machineId)
  const seq = (targetSeq.get(threadId) ?? 0) + 1
  targetSeq.set(threadId, seq)
  try {
    const state = await client.call('threads.target.get', { thread_id: threadId })
    if (threadClient(threadId, machineId) === client && seq === targetSeq.get(threadId)) patch({ target: { threadId, state } })
  } catch {
    // An old daemon has no target API; the thread's own fields stand in.
  }
}

/**
 * Closing a thread without sending lapses its armed harness switch (#218),
 * leaving everything untouched like Cancel. Conditional on the arm's
 * identity, so a pick made after reopening (or on another client) is never
 * cancelled by this late signal, and a same-harness pending pick (#496),
 * which carries no identity, survives closing. No visible control changes:
 * Cancel stays the one action on the armed row.
 */
async function lapseArmedSwitch(threadId: ThreadId, machineId?: string, windowClosing = false) {
  let client: ReturnType<typeof rpc>
  try { client = rpc(threadId, machineId) } catch { return }
  let armedId = targets.get(threadId)?.state.armed_switch_id ?? undefined
  if (!armedId) {
    // The target had not loaded here (armed elsewhere, closed at once):
    // read it once, but only lapse while the thread is still closed, so a
    // pick made after reopening is never the one this signal cancels.
    try {
      const state = await client.call('threads.target.get', { thread_id: threadId })
      targets.set(threadId, { threadId, state })
      armedId = state.armed_switch_id ?? undefined
    } catch { return }
    if (!armedId || (!windowClosing && threadShownInPane(threadId, machineId))) return
  }
  try {
    const state = await client.call('threads.target.lapse_armed', { thread_id: threadId, armed_switch_id: armedId })
    if (threadClient(threadId, machineId) === client) { targets.set(threadId, { threadId, state }); patch({}) }
  } catch {
    // An older daemon has no lapse; the arm stands, as it did before.
  }
}
onThreadClosed((threadId, machineId) => { void lapseArmedSwitch(threadId, machineId) })

/**
 * The window closing closes every thread it shows (#218): lapse each shown
 * thread's armed switch before the close is allowed, the same conditional
 * signal as leaving a thread. The wait is bounded so an away machine cannot
 * hold the window open; the request itself is already on its way.
 */
export async function lapseArmedSwitchesOnWindowClose() {
  const shown = new Map<string, { threadId: ThreadId; machineId?: string }>()
  for (const paneId of getPaneIds()) {
    const pane = getPane(paneId)
    if (pane?.selectedId) shown.set(`${pane.machineId ?? ''}\0${pane.selectedId}`, { threadId: pane.selectedId, machineId: pane.machineId })
  }
  const lapses = Promise.allSettled([...shown.values()].map(({ threadId, machineId }) => lapseArmedSwitch(threadId, machineId, true)))
  await Promise.race([lapses, new Promise((resolve) => setTimeout(resolve, 1500))])
}

const catalogSeq = new Map<string, number>()
/** `refreshAccountCatalog` in `views/Thread.tsx`. */
export async function loadCatalog(threadId: ThreadId, provider: ProviderInstance, projectId: ProjectId, force: boolean, machineId?: string) {
  const key = threadCatalogKey(threadId, provider)
  const client = rpc(threadId, machineId)
  const seq = (catalogSeq.get(threadId) ?? 0) + 1
  catalogSeq.set(threadId, seq)
  catalogLoads.set(threadId, key)
  patch({ catalogLoading: key })
  try {
    const status = await client.call('providers.accounts.catalog', { provider, project_id: projectId, force_refresh: force })
    if (threadClient(threadId, machineId) === client && seq === catalogSeq.get(threadId)) { catalogs.set(threadId, { key, status }); if (catalogs.size > 100) catalogs.delete(catalogs.keys().next().value!); patch({ catalog: { key, status } }) }
    return status
  } finally {
    if (threadClient(threadId, machineId) === client && seq === catalogSeq.get(threadId)) { catalogLoads.delete(threadId); patch({ catalogLoading: null }) }
  }
}

/** The daemon's refusal memory for one agent configuration (#337). An
 * older daemon or an away machine answers nothing: no refusals, so every
 * value stays offered exactly as before. */
export async function loadPickerRefusals(
  client: KokoClient,
  provider: ProviderInstance,
  projectId?: ProjectId,
  sessionId?: string,
): Promise<PickerRefusals> {
  try {
    return await client.call('picker.refusals', { provider, project_id: projectId, session_id: sessionId })
  } catch {
    return NO_REFUSALS
  }
}

/** `changePermission`: `threads.update`, then the target again. */
export async function setThreadMode(threadId: ThreadId, mode: PermissionMode, machineId?: string) {
  const client = rpc(threadId, machineId)
  await client.call('threads.update', { thread_id: threadId, permission_mode: mode })
  if (threadClient(threadId, machineId) !== client) return
  await refreshLists()
  if (threadClient(threadId, machineId) === client) await loadTarget(threadId, machineId)
}

/** Interaction mode (#111): `threads.update`; the thread row carries it back. */
export async function setThreadInteractionMode(threadId: ThreadId, mode: InteractionMode, machineId?: string) {
  const client = rpc(threadId, machineId)
  await client.call('threads.update', { thread_id: threadId, interaction_mode: mode })
  if (threadClient(threadId, machineId) !== client) return
  await refreshLists()
}

/** `chooseTarget` with the thread's target and a new model/effort. */
export async function setThreadModel(threadId: ThreadId, model: string | undefined, effort: string | undefined, machineId?: string) {
  const current = data.target?.threadId === threadId ? data.target.state : null
  const thread = getState().threads.find((t) => t.id === threadId) ?? getState().open.thread
  const provider = current?.target.provider ?? thread?.provider
  if (!provider) return
  const client = rpc(threadId, machineId)
  const state = await client.call('threads.target.set', {
    thread_id: threadId,
    target: { provider, model, effort },
    inherit_account: !current?.account_override,
  })
  if (threadClient(threadId, machineId) === client) patch({ target: { threadId, state } })
}

// ---- sending ----

/** Optimistic follow-ups whose `queue.add` has not answered yet, by id: a reload keeps their
 *  row, and a tray action on the row waits for its delivery instead of racing it. Never rejects. */
const queueing = new Map<string, Promise<void>>()
/** The tail of each thread's queued-follow-up deliveries. Delivery runs in the background, in
 *  submission order, so a slow reply never holds the composer and nothing overtakes. Never rejects. */
const queueChain = new Map<ThreadId, Promise<void>>()
function chainQueued(threadId: ThreadId, deliver: () => Promise<void>): Promise<void> {
  const before = inflight.get(threadId), previous = queueChain.get(threadId)
  const done = (async () => { await before; await previous; await deliver() })()
  queueChain.set(threadId, done)
  void done.then(() => { if (queueChain.get(threadId) === done) queueChain.delete(threadId) })
  return done
}
const dropQueuedRow = (threadId: ThreadId, id: string) =>
  patch((d) => ({ queued: { ...d.queued, [threadId]: (d.queued[threadId] ?? []).filter((m) => m.id !== id) } }))

export async function loadQueue(threadId: ThreadId) {
  // A chat waiting in the outbox, or a thread on a machine that is away, has no queue to read.
  if (newChats.uncreated(threadId)) return
  let client: ReturnType<typeof rpc>
  try { client = rpc(threadId) } catch { return }
  try {
    const r = await client.call('queue.list', { thread_id: threadId })
    if (threadClient(threadId) !== client) return
    // Follow-ups still on their way to `queue.add` keep their place: a reload must not blink them out.
    patch((d) => {
      const blocked = new Map((r.blocked ?? []).map((b) => [b.message_id, b.reason]))
      const listed = r.messages.filter((m) => m.thread_id === threadId)
        .map((m) => blocked.has(m.id) ? { ...m, blocked_reason: blocked.get(m.id) } : m)
      const local = (d.queued[threadId] ?? []).filter((m) => queueing.has(m.id) && !listed.some((l) => l.id === m.id))
      const hold = (r.holds ?? []).find((h) => h.thread_id === threadId)
      const queuedHolds = { ...d.queuedHolds }
      if (hold) queuedHolds[threadId] = hold
      else delete queuedHolds[threadId]
      return { queued: { ...d.queued, [threadId]: [...listed, ...local] }, queuedHolds }
    })
  } catch {
    // Older daemons have no queue.
  }
}

/** Optimistic: a send or steer shows as a pending user block on this frame and this returns before the daemon answers;
 * a rejection stays on that block as "Not sent" with Retry (`pending.ts`). A queued follow-up joins the queue list at
 * once and returns just as fast; its delivery runs behind the thread's earlier sends and follow-ups (`chainQueued`),
 * and a failure leaves the same "Not sent" block, never overwriting a draft typed meanwhile. */
/** Confirmed outcomes of steers someone is watching (`steerQueued`), by send id. `deliverPending`
 *  reports each outcome once; watching never changes the send. */
const steerWatchers = new Map<string, (outcome: SteerOutcome) => void>()
function noteSteerOutcome(send: PendingSend, outcome: SteerOutcome) {
  if (send.delivery !== 'steer') return
  const watch = steerWatchers.get(send.id)
  if (!watch) return
  steerWatchers.delete(send.id)
  watch(outcome)
}

/** Sends to a thread; resolves with the pending send's id (send-and-advance waits on it, `composer/sendAdvance.ts`).
 *  `onSteerOutcome` hears the confirmed outcome of a steer (`steerFeedback.ts`); it does not steer the send. */
export async function sendToThread(threadId: ThreadId, message: UserMessage, delivery: 'send' | 'queue' | 'steer', fromQueue = false, onSteerOutcome?: (outcome: SteerOutcome) => void): Promise<string> {
  // Writing in a thread is use: the next new chat starts in its project.
  const written = getState().threads.find((t) => t.id === threadId) ?? (getState().open.thread?.id === threadId ? getState().open.thread : undefined)
  if (written) recordProjectUse(ownProjectId(written), machineHub().view().projects)
  // A new chat the daemon has not made yet has no queue to join: a follow-up typed while it starts
  // (or while its failure shows) goes as a pending send behind the first prompt (`deliverPending`),
  // so it can neither overtake it nor replace it, and a failed create keeps it as a bubble.
  const palMentions = extractPalMentions(message.parts)
  if (palMentions.length > 0) {
    recordPalMentions(palMentions.map((m) => m.pal_id))
    // Tagged Pal consultations run against a snapshot without blocking on the primary agent.
    delivery = 'send'
  }
  if (delivery === 'queue' && newChats.uncreated(threadId)) delivery = 'send'
  if (delivery === 'queue') {
    const client = rpc(threadId), item: QueuedMessage = { id: crypto.randomUUID(), thread_id: threadId, message }
    patch((d) => ({ queued: { ...d.queued, [threadId]: [...(d.queued[threadId] ?? []), item] } }))
    queueing.set(item.id, chainQueued(threadId, () => deliverQueued(threadId, item, client)))
    return item.id
  }
  // A composer steer names the running turn it means to join, from the open
  // transcript's tail: if that turn ended in flight, the daemon refuses it
  // before recording anything and it queues behind the follow-ups instead of
  // starting a turn ahead of them. A follow-up steered out of the queue
  // (`fromQueue`) stays unnamed: it already held its place in line, and the
  // follow-up fallback is what keeps that place if the turn just ended.
  const open = getState().open
  const expectedTurnId = delivery === 'steer' && !fromQueue && open.thread?.id === threadId ? runningTurnId(open.blocks, open.thread.status) : undefined
  const send: PendingSend = { id: crypto.randomUUID(), threadId, message, at: new Date().toISOString(), delivery, state: 'sending', ...(expectedTurnId ? { expectedTurnId } : {}) }
  if (delivery === 'steer' && onSteerOutcome) steerWatchers.set(send.id, onSteerOutcome)
  addPending(send)
  const before = inflight.get(threadId)
  if (delivery === 'steer') { void (before ?? Promise.resolve()).then(() => deliverPending(send)); return send.id }
  // A plain send submitted after queued follow-ups still being delivered waits for them, so it
  // cannot start a turn ahead of a follow-up the daemon has not been told about yet.
  const queuedBefore = queueChain.get(threadId)
  track(threadId, (async () => { await queuedBefore; await deliverPending(send) })())
  return send.id
}

/** A thread's send the daemon has not answered yet. A follow-up (queued or steered) waits for it, so it cannot reach the
 *  daemon first and overtake it: a worktree thread's send can take seconds, while `queue.add` on a thread that is not
 *  running yet starts its turn at once. Never rejects (`deliverPending` catches). */
const inflight = new Map<ThreadId, Promise<void>>()
function track(threadId: ThreadId, done: Promise<void>) {
  inflight.set(threadId, done)
  void done.then(() => { if (inflight.get(threadId) === done) inflight.delete(threadId) })
}

/** One queued follow-up's background delivery. Success re-reads the queue so the tray shows the
 *  daemon's row. Failure keeps the text recoverable: a "Not sent" block with Retry and Edit,
 *  except an away machine's failed local write, which hands the draft back (appended, so a draft
 *  typed meanwhile stays whole) like a failed send's does. */
async function deliverQueued(threadId: ThreadId, item: QueuedMessage, client: ReturnType<typeof rpc>) {
  try {
    await client.call('queue.add', item)
  } catch (e) {
    // The thread's machine is away: the follow-up waits in this machine's outbox instead, as a
    // waiting bubble once the local write lands. If that write fails, the draft and its
    // attachments go back to the composer and no waiting state is shown.
    const machine = e instanceof OfflineError ? machineOfThreadId(threadId) : undefined
    if (!machine) {
      dropQueuedRow(threadId, item.id)
      addPending({ id: item.id, threadId, message: item.message, at: new Date().toISOString(), delivery: 'queue', state: 'failed', error: sendFailure(e), dismissed: false })
      queueing.delete(item.id)
      return
    }
    addPending({ id: item.id, threadId, message: item.message, at: new Date().toISOString(), delivery: 'queue', state: 'sending' })
    try {
      await queueSend(machine, { thread_id: threadId, message: item.message, message_id: item.id })
    } catch (queueError) {
      removePending(threadId, item.id)
      dropQueuedRow(threadId, item.id)
      queueing.delete(item.id)
      if (restoreToComposer(`thread:${threadId}`, item.message.parts, item.message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''))) {
        void import('../problems/toast.ts').then(({ toastProblem }) => toastProblem(queueError, { action: 'queue your message for the other machine' })).catch(() => {})
      } else {
        addPending({ id: item.id, threadId, message: item.message, at: new Date().toISOString(), delivery: 'queue', state: 'failed', error: sendFailure(queueError), dismissed: false })
      }
      return
    }
    dropQueuedRow(threadId, item.id)
    queueing.delete(item.id)
    return
  }
  queueing.delete(item.id)
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

async function deliverPending(send: PendingSend) {
  try {
    if (newChats.uncreated(send.threadId)) {
      // The daemon has no row for this new chat yet: its create runs again with the same thread id (a Retry, or an
      // edited first message with its own id). The daemon answers a repeat from the first call.
      const chat = newChats.get(send.threadId)!
      const original = pendingFor(send.threadId).find((p) => p.id === chat.messageId)
      if (send.id !== chat.messageId && original) {
        // A follow-up typed while the chat was starting, or while its failure showed. The first prompt is
        // still unsent, so it goes first, unchanged: this message must never replace it. (Edit removes the
        // original bubble first, which is how an edited first message takes the other path below.)
        if (chat.state === 'waiting') {
          // Behind the queued create in the same outbox, so it goes when that machine takes the chat.
          if (chat.machineId) return queueSend(chat.machineId, { thread_id: send.threadId, message: send.message, message_id: send.id })
          return updatePending(send.threadId, send.id, { state: 'waiting' })
        }
        const done = await newChats.retry(send.threadId)
        if (!done || done.state === 'failed') {
          const error = asSendFailure(done?.error ?? '')
          updatePending(send.threadId, chat.messageId, { state: 'failed', error, dismissed: false })
          return updatePending(send.threadId, send.id, { state: 'failed', error, dismissed: false })
        }
        if (done.state === 'waiting') {
          updatePending(send.threadId, chat.messageId, { state: 'waiting', held: !!done.held, ...(done.machineId ? { machineId: done.machineId } : {}) })
          if (done.machineId) return queueSend(done.machineId, { thread_id: send.threadId, message: send.message, message_id: send.id })
          return updatePending(send.threadId, send.id, { state: 'waiting' })
        }
        if (done.adoptedId) {
          await rpc().call('threads.send', { thread_id: done.adoptedId, message: send.message, message_id: send.id })
          removePending(send.threadId, send.id)
          return adoptNewChat(getFocusedPaneId(), send.threadId, done.adoptedId, chat.messageId)
        }
        updatePending(send.threadId, chat.messageId, { state: 'accepted', error: undefined })
        await rpc(send.threadId).call('threads.send', { thread_id: send.threadId, message: send.message, message_id: send.id })
      } else {
        const done = await newChats.retry(send.threadId, chat.messageId === send.id ? undefined : { message: send.message, messageId: send.id })
        if (done?.state === 'failed') return updatePending(send.threadId, send.id, { state: 'failed', error: asSendFailure(done.error ?? ''), dismissed: false })
        if (done?.adoptedId) return adoptNewChat(getFocusedPaneId(), send.threadId, done.adoptedId, send.id)
        if (done?.state === 'waiting') return updatePending(send.threadId, send.id, { state: 'waiting', held: !!done.held, ...(done.machineId ? { machineId: done.machineId } : {}) })
      }
    } else if (send.delivery === 'queue') {
      // Retry of a follow-up whose queue delivery failed: it queues again under its own id, and
      // the tray row replaces the bubble.
      await rpc(send.threadId).call('queue.add', { id: send.id, thread_id: send.threadId, message: send.message })
      removePending(send.threadId, send.id)
      await loadQueue(send.threadId)
      return
    } else if (send.delivery === 'send') {
      const palMentions = extractPalMentions(send.message.parts)
      const replyTo = palMentions.length > 0 ? takeReplyToConsultation(send.threadId) : null
      const result = await rpc(send.threadId).call('threads.send', {
        thread_id: send.threadId,
        message: send.message,
        message_id: send.id,
        ...(palMentions.length > 0 ? { pal_mentions: palMentions } : {}),
        ...(replyTo ? { reply_to_consultation_id: replyTo } : {}),
      })
      // The turn had already started (a Pal chat takes it anyway): the queue row is its one representation.
      if (result?.queued) {
        removePending(send.threadId, send.id)
        await loadQueue(send.threadId)
        return
      }
    } else {
      const result = await rpc(send.threadId).call('threads.steer', { thread_id: send.threadId, id: send.id, message: send.message, ...(send.expectedTurnId ? { expected_turn_id: send.expectedTurnId } : {}) })
      if (result?.queued) {
        // The turn could not take it and the daemon queued it as a normal
        // follow-up under this id: the tray row is its one representation,
        // not an accepted bubble beside it, and it was not steered.
        removePending(send.threadId, send.id)
        noteSteerOutcome(send, 'returned-to-queue')
        await loadQueue(send.threadId)
        return
      }
      updatePending(send.threadId, send.id, { state: 'accepted' })
      noteSteerOutcome(send, 'steered')
      return
    }
    updatePending(send.threadId, send.id, { state: 'accepted' })
  } catch (e) {
    // A named steer whose turn ended was refused before anything was
    // recorded: queue it behind the follow-ups already waiting, in the
    // order it was sent, instead of leaving a failed bubble to retry ahead
    // of them.
    if (send.delivery === 'steer' && isSteerTurnEnded(e)) return requeueRefusedSteer(send)
    // The thread's machine is away: the message (a send or a steer alike) waits in the outbox and
    // goes when the machine returns, shown waiting only after the local queue write lands.
    const machine = e instanceof OfflineError ? machineOfThreadId(send.threadId) : undefined
    if (machine) {
      try {
        await queueSend(machine, { thread_id: send.threadId, message: send.message, message_id: send.id })
        // Held in the outbox for the away machine: confirmed queued, not steered and not failed.
        noteSteerOutcome(send, 'still-queued')
        return
      } catch (queueError) {
        // The local write failed, so the send was never accepted: the draft and its attachments go
        // back to the composer for editing and retry, and no bubble stays behind. With no composer
        // showing the thread, the failed bubble keeps the message instead of losing it.
        if (restoreToComposer(`thread:${send.threadId}`, send.message.parts, send.message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''))) {
          removePending(send.threadId, send.id)
          noteSteerOutcome(send, 'failed')
          void import('../problems/toast.ts').then(({ toastProblem }) => toastProblem(queueError, { action: 'queue your message for the other machine' })).catch(() => {})
          return
        }
        e = queueError
      }
    }
    updatePending(send.threadId, send.id, { state: 'failed', error: sendFailure(e) })
    noteSteerOutcome(send, 'failed')
  }
}

/** Queue a refused named steer behind the waiting follow-ups under its own id. A failure
 * stays a failed bubble whose Retry queues it again, never a send ahead of the line. */
async function requeueRefusedSteer(send: PendingSend) {
  return chainQueued(send.threadId, () => requeueRefusedSteerNow(send))
}
async function requeueRefusedSteerNow(send: PendingSend) {
  try {
    await rpc(send.threadId).call('queue.add', { id: send.id, thread_id: send.threadId, message: send.message })
  } catch (e) {
    updatePending(send.threadId, send.id, { state: 'failed', error: sendFailure(e) })
    noteSteerOutcome(send, 'failed')
    return
  }
  patch((d) => {
    const queued = d.queued[send.threadId] ?? []
    return queued.some((m) => m.id === send.id) ? {} : { queued: { ...d.queued, [send.threadId]: [...queued, { id: send.id, thread_id: send.threadId, message: send.message }] } }
  })
  removePending(send.threadId, send.id)
  noteSteerOutcome(send, 'returned-to-queue')
  await loadQueue(send.threadId)
}

/** Retry a failed send with its own id: a daemon that did accept it answers with the same turn (`turn_started_receipt`). A
 * steer whose turn has ended goes as a normal send, unless it named its turn: then it queues in line. */
export function retryPending(threadId: ThreadId, id: string) {
  const send = pendingFor(threadId).find((p) => p.id === id && p.state === 'failed')
  if (!send) return
  const thread = getState().threads.find((t) => t.id === threadId) ?? getState().open.thread
  const live = thread?.status === 'running' || thread?.status === 'awaiting-approval'
  const next: PendingSend = { ...send, delivery: send.delivery === 'steer' && !live && !send.expectedTurnId ? 'send' : send.delivery, state: 'sending', error: undefined, dismissed: false }
  addPending(next)
  // A named steer retries as a steer: the daemon answers its receipt if it
  // did record it, and refuses it for requeueing if its turn has ended.
  if (next.delivery === 'send') track(threadId, deliverPending(next))
  else if (next.delivery === 'queue') void chainQueued(threadId, () => deliverPending(next))
  else void deliverPending(next)
}

/** What the composer held when it sent: the text with its chips and the attachments with their previews. */
export interface SentDraft {
  text: string
  attachments: readonly { id: string; name: string; media_type: string; size: number; label: string; path: string }[]
  references: DraftReferences | null
  quotes?: readonly Quote[]
}
// Keyed by the sent message's parts: a pending send keeps that array as its bubble's message, and it goes with it.
const sentDrafts = new WeakMap<readonly ContentPart[], SentDraft>()
export function rememberSentDraft(parts: readonly ContentPart[], draft: SentDraft) { sentDrafts.set(parts, draft) }

// A failed send's Edit puts the whole draft back into that thread's composer (`ComposerView` registers by draft key).
const restorers = new Map<string, (draft: SentDraft) => void>()
export function onComposerRestore(draftKey: string, restore: (draft: SentDraft) => void) {
  restorers.set(draftKey, restore)
  const bare = draftKey.slice(draftKey.indexOf(':') + 1)
  const waiting = waitingSeeds.get(bare)
  if (waiting) { waitingSeeds.delete(bare); for (const seed of waiting) setTimeout(() => restore(seed), 0) }
  return () => { if (restorers.get(draftKey) === restore) restorers.delete(draftKey) }
}
/** `draftKey` without its pane prefix (`main:thread:<id>`): the focused pane's composer first, else any showing it. Restores
 *  the draft `parts` were sent from; without one (sent elsewhere), `fallbackText`. */
export function restoreToComposer(draftKey: string, parts: readonly ContentPart[], fallbackText: string): boolean {
  const keys = [...restorers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const restore = restorers.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!restore) return false
  restore(sentDrafts.get(parts) ?? { text: fallbackText, attachments: [], references: null })
  return true
}

// A draft seeded from outside the composer (a new chat started from a selection, #290): text and quote
// chips land in the composer showing `draftKey`, or wait for it to mount. Seeding appends, like a restore:
// words already drafted for that chat are never overwritten.
const waitingSeeds = new Map<string, SentDraft[]>()
export function seedComposerDraft(draftKey: string, seed: { text: string; quotes?: readonly Quote[] }) {
  seedComposerDraftFull(draftKey, { text: seed.text, attachments: [], references: null, quotes: seed.quotes })
}

/** A whole draft seeded into the composer showing `draftKey` (text, attachments, quotes), appending like a
 *  restore, or waiting for that composer to mount. */
export function seedComposerDraftFull(draftKey: string, draft: SentDraft) {
  const keys = [...restorers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const restore = restorers.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!restore) {
    waitingSeeds.set(draftKey, [...(waitingSeeds.get(draftKey) ?? []).slice(-3), draft])
    return
  }
  restore(draft)
}

// A composer handing its unsent draft over (`ComposerView` registers by draft key): when a retried chat
// lands under another thread id, what was typed while its failure showed moves with it instead of
// staying behind in a composer nobody will open again. Taking clears the source composer.
const draftTakers = new Map<string, () => SentDraft | null>()
export function onComposerDraftTake(draftKey: string, take: () => SentDraft | null) {
  draftTakers.set(draftKey, take)
  return () => { if (draftTakers.get(draftKey) === take) draftTakers.delete(draftKey) }
}
/** The unsent draft of the composer showing `draftKey` (without its pane prefix), taken and cleared. */
export function takeComposerDraft(draftKey: string, paneId = getFocusedPaneId()): SentDraft | null {
  const keys = [...draftTakers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${paneId}:${draftKey}`
  const take = draftTakers.get(keys.includes(focused) ? focused : keys[0] ?? '')
  return take?.() ?? null
}

// A send requested from outside the composer (the new-chat-from-selection dialog's Send, #290): the
// composer showing `draftKey` submits through its ordinary path, or when it mounts. A queued send
// fires after any queued seed for the same composer, so the seeded words are what sends.
const senders = new Map<string, () => void>()
const waitingSends = new Set<string>()
export function onComposerSendRequest(draftKey: string, send: () => void) {
  senders.set(draftKey, send)
  const bare = draftKey.slice(draftKey.indexOf(':') + 1)
  if (waitingSends.delete(bare)) setTimeout(send, 0)
  return () => { if (senders.get(draftKey) === send) senders.delete(draftKey) }
}
export function requestComposerSend(draftKey: string) {
  const keys = [...senders.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const send = senders.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!send) {
    waitingSends.add(draftKey)
    return
  }
  send()
}

// A chip made outside the composer (an element ⌥-clicked in the Preview) goes into that thread's composer at its caret.
const chipInserters = new Map<string, (part: MentionPart) => void>()
/** Chips made while no composer showed the thread (its Preview tab was in front): they land when its composer is back. */
const waitingChips = new Map<string, MentionPart[]>()
export function onComposerInsertChip(draftKey: string, insert: (part: MentionPart) => void) {
  chipInserters.set(draftKey, insert)
  // The registered key carries its pane prefix (`main:thread:<id>`); the waiting chips are keyed without it.
  const bare = draftKey.slice(draftKey.indexOf(':') + 1)
  const waiting = waitingChips.get(bare)
  if (waiting) { waitingChips.delete(bare); for (const part of waiting) setTimeout(() => insert(part), 0) }
  return () => { if (chipInserters.get(draftKey) === insert) chipInserters.delete(draftKey) }
}
const replyToConsultationByThread = new Map<ThreadId, string>()
export function setReplyToConsultation(threadId: ThreadId, consultationId: string | null) {
  if (consultationId) replyToConsultationByThread.set(threadId, consultationId)
  else replyToConsultationByThread.delete(threadId)
}
export function takeReplyToConsultation(threadId: ThreadId): string | null {
  const id = replyToConsultationByThread.get(threadId) ?? null
  replyToConsultationByThread.delete(threadId)
  return id
}
/** Insert a Pal mention chip into a thread composer, optionally linking it as a reply to a consultation. */
export function requestInsertPalMention(threadId: ThreadId, pal: { id: string; name: string }, replyToConsultationId?: string): boolean {
  if (replyToConsultationId) setReplyToConsultation(threadId, replyToConsultationId)
  recordPalMentions([pal.id])
  const inserted = insertChipIntoComposer(`thread:${threadId}`, palMentionPart(pal))
  focusThreadComposer(getFocusedPaneId())
  return inserted
}
// A quote made in the transcript (`transcript/QuoteToolbar.tsx`) lands in that thread's composer as a citation chip.
const quoteInserters = new Map<string, (quote: Quote) => boolean>()
/** Quotes made while no composer showed the thread: they land when its composer is back. */
const waitingQuotes = new Map<string, Quote[]>()
export function onComposerInsertQuote(draftKey: string, insert: (quote: Quote) => boolean) {
  quoteInserters.set(draftKey, insert)
  const bare = draftKey.slice(draftKey.indexOf(':') + 1)
  const waiting = waitingQuotes.get(bare)
  if (waiting) { waitingQuotes.delete(bare); for (const quote of waiting) setTimeout(() => insert(quote), 0) }
  return () => { if (quoteInserters.get(draftKey) === insert) quoteInserters.delete(draftKey) }
}
/** A targeted quote must land in that exact pane now. Only ordinary selections may wait for a composer. */
export function insertQuoteIntoComposer(draftKey: string, quote: Quote, paneId?: string): boolean {
  if (paneId !== undefined) return quoteInserters.get(`${paneId}:${draftKey}`)?.(quote) ?? false
  const keys = [...quoteInserters.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const insert = quoteInserters.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!insert) {
    waitingQuotes.set(draftKey, [...(waitingQuotes.get(draftKey) ?? []).slice(-7), quote])
    return false
  }
  return insert(quote)
}

// A file made outside the composer (a preview recording) attaches to that thread's draft like a picked file.
const fileAttachers = new Map<string, (path: string) => void>()
/** Files made while no composer showed the thread: they attach when its composer is back. */
const waitingFiles = new Map<string, string[]>()
export function onComposerAttachFile(draftKey: string, attach: (path: string) => void) {
  fileAttachers.set(draftKey, attach)
  const bare = draftKey.slice(draftKey.indexOf(':') + 1)
  const waiting = waitingFiles.get(bare)
  if (waiting) { waitingFiles.delete(bare); for (const path of waiting) setTimeout(() => attach(path), 0) }
  return () => { if (fileAttachers.get(draftKey) === attach) fileAttachers.delete(draftKey) }
}

/** Attaches the file at `path` to the composer showing `draftKey` (without its pane prefix): the focused pane's
 *  first. False when none shows it yet; the file then attaches when one does. Attaching never sends. */
export function attachFileToComposer(draftKey: string, path: string): boolean {
  const keys = [...fileAttachers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const attach = fileAttachers.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!attach) {
    waitingFiles.set(draftKey, [...(waitingFiles.get(draftKey) ?? []).slice(-63), path])
    return false
  }
  attach(path)
  return true
}

/** Inserts `part` into the composer showing `draftKey` (without its pane prefix): the focused pane's first. False when none shows it. */
export function insertChipIntoComposer(draftKey: string, part: MentionPart): boolean {
  const keys = [...chipInserters.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const insert = chipInserters.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!insert) {
    waitingChips.set(draftKey, [...(waitingChips.get(draftKey) ?? []).slice(-7), part])
    return false
  }
  insert(part)
  return true
}

// Restored answers to questions that closed without a recorded answer land in that
// thread's composer as editable text with their attachments (`ComposerView`
// registers by draft key and merges without duplicating).
const answerRestorers = new Map<string, (lines: string[], attachments: QuestionDraftAttachment[]) => boolean>()
export function onComposerRestoreAnswers(draftKey: string, restore: (lines: string[], attachments: QuestionDraftAttachment[]) => boolean) {
  answerRestorers.set(draftKey, restore)
  return () => { if (answerRestorers.get(draftKey) === restore) answerRestorers.delete(draftKey) }
}
/** Puts `lines` into the composer showing `draftKey` (without its pane prefix): the focused pane first, then any other
 *  pane that accepts them. False when no composer took them (none shows it, or every one is read-only), so the caller
 *  keeps the saved answers instead of forgetting them. */
export function restoreAnswersToComposer(draftKey: string, lines: string[], attachments: QuestionDraftAttachment[] = []): boolean {
  const keys = [...answerRestorers.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const ordered = keys.includes(focused) ? [focused, ...keys.filter((key) => key !== focused)] : keys
  return ordered.some((key) => answerRestorers.get(key)?.(lines, attachments))
}

/** Resume a paused queue: acknowledge the settled turn that paused it and
 * let the follow-ups dispatch in order. A stale hold changes nothing on the
 * daemon; either way the queue re-reads, so the tray shows the truth. */
export async function resumeQueued(threadId: ThreadId, hold: QueueHold) {
  const client = rpc(threadId)
  try {
    await client.call('queue.resume', { thread_id: threadId, turn_id: hold.turn_id })
  } finally {
    if (threadClient(threadId) === client) await loadQueue(threadId)
  }
}

/** True when the daemon running this thread can pause one follow-up on
 * its own (`queue.pause.v1`); an older daemon's rows get no Pause control
 * instead of a control that would only fail. */
export function supportsQueuePause(threadId: ThreadId): boolean {
  try { return !!rpc(threadId).info?.features?.includes(QUEUE_PAUSE_FEATURE) } catch { return false }
}

/** True when the daemon that runs `threadId` hands a Pal chat's queued message into the running turn itself. */
export function supportsPalJoin(threadId: ThreadId): boolean {
  try { return !!rpc(threadId).info?.features?.includes(PAL_QUEUE_JOIN_FEATURE) } catch { return false }
}

/** Pause or resume one queued follow-up. The row shows its new state at
 * once; the daemon owns the flag, and the queue re-reads either way so
 * the tray never shows a pause the daemon refused (a row already
 * sending). Later follow-ups keep sending around a paused row. */
export async function setQueuedPaused(threadId: ThreadId, id: string, paused: boolean) {
  await queueing.get(id)
  const client = rpc(threadId)
  patch((d) => ({ queued: { ...d.queued, [threadId]: (d.queued[threadId] ?? []).map((m) => m.id === id ? { ...m, paused } : m) } }))
  try {
    await client.call('queue.set_paused', { thread_id: threadId, id, paused })
  } catch (e) {
    if (threadClient(threadId) === client) await loadQueue(threadId)
    throw e
  }
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

export async function removeQueued(threadId: ThreadId, id: string) {
  await queueing.get(id)
  const client = rpc(threadId)
  await client.call('queue.remove', { thread_id: threadId, id })
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

/** A queued follow-up edited in place: `queue.update` replaces its message and keeps its queue position. The daemon
 *  refuses one that already started, so an edit can never send a follow-up twice. */
export async function updateQueued(threadId: ThreadId, item: QueuedMessage) {
  await queueing.get(item.id)
  const client = rpc(threadId)
  await client.call('queue.update', item)
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

/** Moves a queued follow-up one position, past the neighbor it crosses. The swap shows at once; the daemon
 *  resolves it against the current queue and refuses a stale anchor (the neighbor vanished, stopped being
 *  adjacent, or is already sending) with a typed problem, and the queue re-reads either way so the tray
 *  never shows an order the daemon would not send. */
export async function moveQueued(threadId: ThreadId, id: string, direction: QueueMoveDirection) {
  await queueChain.get(threadId)
  const items = data.queued[threadId] ?? []
  const anchorId = queueMoveAnchor(items, id, direction)
  if (!anchorId) return
  const client = rpc(threadId)
  patch((d) => ({ queued: { ...d.queued, [threadId]: applyQueueMove(d.queued[threadId] ?? [], id, anchorId) } }))
  try {
    await client.call('queue.move', { thread_id: threadId, id, anchor_id: anchorId })
  } catch (e) {
    if (threadClient(threadId) === client) await loadQueue(threadId)
    throw e
  }
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

/** Merges a queued follow-up into the one directly before it. The daemon
 * resolves it against the current queue and refuses a changed queue (a row
 * vanished, stopped being adjacent, is already sending, or does not belong
 * with its neighbor) with a typed problem; the queue re-reads either way so
 * the tray never shows a merge the daemon would not send. */
export async function mergeQueued(threadId: ThreadId, id: string) {
  await queueChain.get(threadId)
  const intoId = previousQueuedId(data.queued[threadId] ?? [], id)
  if (!intoId) return
  const client = rpc(threadId)
  try {
    await client.call('queue.merge', { thread_id: threadId, id, into_id: intoId })
  } catch (e) {
    if (threadClient(threadId) === client) await loadQueue(threadId)
    throw e
  }
  if (threadClient(threadId) === client) await loadQueue(threadId)
}

/** Records which queued follow-up a thread's composer is editing (null when
 * the edit ends, however it ends), so the tray can hold merges that would
 * fold under the edit while removal stays available. */
export function setQueuedEditing(threadId: ThreadId, id: string | null) {
  if ((data.queuedEditing[threadId] ?? null) === id) return
  const queuedEditing = { ...data.queuedEditing }
  if (id) queuedEditing[threadId] = id
  else delete queuedEditing[threadId]
  patch({ queuedEditing })
}

// The daemon edit hold behind an open queued edit (`queuedEditHold.ts`): it
// outlives the composer, so switching threads or unmounting the composer
// never lets the row dispatch half-edited. Only the edit ending releases it.
const queuedEditHolds = new QueuedEditHolds({
  lock: (threadId, id, sessionId) => rpc(threadId).call('queue.edit_lock', { thread_id: threadId, id, session_id: sessionId }),
  unlock: (receipt) => rpc(receipt.thread_id).call('queue.edit_unlock', receipt),
})
// A window closing releases its holds on the way out; the daemon lease is
// the backstop when the process cannot finish the unlock.
if (typeof process !== 'undefined' && typeof process.on === 'function') {
  process.on('beforeExit', () => queuedEditHolds.releaseAll())
}

/** True when the daemon running this thread holds a queued follow-up while it is edited (`queue.edit_lock.v1`). */
export function supportsQueueEditLock(threadId: ThreadId): boolean {
  try { return !!rpc(threadId).info?.features?.includes(QUEUE_EDIT_LOCK_FEATURE) } catch { return false }
}

/**
 * Take the daemon hold for a queued edit. False when an older daemon has no
 * hold and the edit opens unlocked, as before; rejects when the row cannot
 * be held (already sending, removed, or unreachable), so a fresh edit never
 * opens unheld. A restored edit that rejects keeps retrying in the
 * background until it lands or the edit ends.
 */
export async function holdQueuedEdit(threadId: ThreadId, id: string, fingerprint?: string): Promise<boolean> {
  if (!supportsQueueEditLock(threadId)) return false
  await queuedEditHolds.acquire(threadId, id, fingerprint)
  return true
}

/** End the hold for one queued edit (save, cancel, or the row leaving or changing). */
export function releaseQueuedEditHold(threadId: ThreadId, id: string) {
  queuedEditHolds.release(threadId, id)
}

// Another client's queue change (or this one's, echoed back) re-reads the
// queue of any thread whose queue is on screen, so reorders converge live.
// A turn starting or resuming re-reads it too: a manual send elsewhere
// clears the pause, and the tray must not keep showing it.
onThreadEvent((threadId, event) => {
  // A held row that leaves, merges away, dispatches, or changes elsewhere
  // ends its edit hold here, even while its composer is switched away; the
  // edited text then stays a plain draft, as the composer reports on return.
  if (event.kind === 'message_removed') queuedEditHolds.release(threadId, event.message_id)
  else if (event.kind === 'message_queue_merged') queuedEditHolds.release(threadId, event.merged_id)
  else if (event.kind === 'turn_started') queuedEditHolds.release(threadId, event.message_id)
  else if (event.kind === 'message_queue_updated') {
    queuedEditHolds.noteRowChanged(threadId, event.message.id, fingerprintQueuedParts(event.message.message.parts))
  } else if (event.kind === 'thread_archived') queuedEditHolds.releaseThread(threadId)
  if (!queueHoldMayChange(event.kind) && event.kind !== 'message_queue_updated' && event.kind !== 'message_queue_moved' && event.kind !== 'message_queue_merged') return
  if (!(threadId in data.queued) && getState().selectedId !== threadId) return
  void loadQueue(threadId)
})

// Editing a queued follow-up loads it into that thread's composer (`ComposerView` registers by draft key, like the
// failed-send restore above).
const queuedEditors = new Map<string, (item: QueuedMessage) => void>()
export function onComposerEditQueued(draftKey: string, edit: (item: QueuedMessage) => void) {
  queuedEditors.set(draftKey, edit)
  return () => { if (queuedEditors.get(draftKey) === edit) queuedEditors.delete(draftKey) }
}
/** Loads `item` into the composer showing `thread:<id>`: the focused pane's first. False when none shows it. */
export function requestQueuedEdit(threadId: ThreadId, item: QueuedMessage): boolean {
  const draftKey = `thread:${threadId}`
  const keys = [...queuedEditors.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const edit = queuedEditors.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!edit) return false
  edit(item)
  return true
}

/** What an edit-from-here rewind hands the composer: the rewound message's
 *  parts, and one line naming what the rewind did (files kept or restored). */
export interface EditFromHereDraft {
  parts: ContentPart[]
  outcome: string
}

// Editing an earlier message rewinds the thread first, then loads the message
// into that thread's composer (`ComposerView` registers by draft key, like the
// queued edit above).
const editFromHereLoaders = new Map<string, (draft: EditFromHereDraft) => void>()
export function onComposerEditFromHere(draftKey: string, load: (draft: EditFromHereDraft) => void) {
  editFromHereLoaders.set(draftKey, load)
  return () => { if (editFromHereLoaders.get(draftKey) === load) editFromHereLoaders.delete(draftKey) }
}
/** Loads `draft` into the composer showing `thread:<id>`: the focused pane's first. False when none shows it. */
export function requestEditFromHere(threadId: ThreadId, draft: EditFromHereDraft): boolean {
  const draftKey = `thread:${threadId}`
  const keys = [...editFromHereLoaders.keys()].filter((key) => key === draftKey || key.endsWith(`:${draftKey}`))
  const focused = `${getFocusedPaneId()}:${draftKey}`
  const load = editFromHereLoaders.get(keys.includes(focused) ? focused : keys[0] ?? '')
  if (!load) return false
  load(draft)
  return true
}

/** A queued follow-up sent into the running turn now. It leaves the queue first, so the turn's end cannot deliver it too;
 *  if the queue no longer has it (the turn just ended and sent it), nothing more is sent. What happened is reported for
 *  that message (`steerFeedback.ts`): steered, back in the queue as a normal follow-up, still queued after a short wait,
 *  or unconfirmed after a longer one. Reporting only observes the send by id; it never cancels, resends, or reorders it.
 *  `onFeedback` replaces the toast (tests, a caller with its own surface). */
export async function steerQueued(threadId: ThreadId, item: QueuedMessage, onFeedback?: (outcome: SteerOutcome, copy: SteerFeedbackCopy, sendId: string) => void) {
  await removeQueued(threadId, item.id)
  // The send can confirm before its id comes back here; buffer that outcome
  // until the observer exists so a fast steer is still reported.
  let observer: ReturnType<typeof observeSteerFeedback> | null = null
  let buffered: SteerOutcome | null = null
  const sendId = await sendToThread(threadId, item.message, 'steer', true, (outcome) => {
    if (observer) observer.settle(outcome)
    else buffered = outcome
  })
  const report = onFeedback
    ? (outcome: SteerOutcome, copy: SteerFeedbackCopy) => onFeedback(outcome, copy, sendId)
    : (outcome: SteerOutcome, copy: SteerFeedbackCopy) => {
        // One toast per tracked message: a later confirmed outcome updates
        // the still-queued or unconfirmed toast in place.
        void import('../shell/toasts.tsx')
          .then(({ toast }) => toast[copy.kind](copy.title, { id: `steer-${sendId}`, description: copy.description, duration: copy.duration }))
          .catch(() => {})
      }
  observer = observeSteerFeedback({
    preview: steerPreview(item.message.parts),
    report,
    observe: (): SteerObservation => {
      if ((data.queued[threadId] ?? []).some((m) => m.id === sendId)) return 'queued'
      const pending = pendingFor(threadId).find((p) => p.id === sendId)
      if (pending?.state === 'failed') return 'failed'
      if (pending?.state === 'waiting' || pending?.state === 'waiting_update') return 'queued'
      const open = getState().open
      if (open.thread?.id === threadId && open.blocks.some((b) => b.kind === 'user' && b.id === sendId)) return 'landed'
      return pending ? 'in-flight' : 'unknown'
    },
    onExpire: () => { steerWatchers.delete(sendId) },
  })
  if (buffered) observer.settle(buffered)
  return sendId
}

export async function interruptThread(threadId: ThreadId) {
  await rpc(threadId).call('threads.interrupt', { thread_id: threadId, seen_through: seenThrough(threadId) })
}

export async function stopPalConsultations(threadId: ThreadId, consultationId?: string) {
  await rpc(threadId).stopPalConsultation(threadId, consultationId)
}

export async function retryPalConsultation(threadId: ThreadId, consultationId: string) {
  await rpc(threadId).retryPalConsultation(threadId, consultationId)
}

/** A new chat from the home screen, optimistic (`composer/newChats.ts`): the thread gets its id here, its row and page show
 *  on this frame with the prompt as a pending bubble, and `create` makes it on the daemon behind them. A failure stays on the
 *  thread page as the bubble's "Not sent" with Retry and Edit; both reuse the thread id. Returns the thread id. */
export function launchNewChat(opts: {
  paneId?: string
  threadId: ThreadId
  thread: Thread
  message: UserMessage
  worktree: boolean
  /** Makes the thread with `thread_id` = `threadId` and delivers `message` with `message_id` = `messageId`. */
  create: NewChatCreate
  /** The first message's id, when the create already ran under it (an away machine's queued create). */
  messageId?: string
  /** The chat is made on another machine (`thread.machineId`); its name says who a waiting send waits for. */
  machine?: { id: MachineId; name: string }
  /** Switch the pane to the new thread (the default). A comparison's other runs start without stealing the page. */
  select?: boolean
}): ThreadId {
  const paneId = opts.paneId ?? getFocusedPaneId()
  const client = rpc()
  const send: PendingSend = { id: opts.messageId ?? crypto.randomUUID(), threadId: opts.threadId, message: opts.message, at: new Date().toISOString(), delivery: 'send', state: 'sending' }
  addPending(send)
  const started = newChats.start({ threadId: opts.threadId, messageId: send.id, message: opts.message, worktree: opts.worktree, thread: opts.thread, ...(opts.machine ? { machineId: opts.machine.id, machineName: opts.machine.name } : {}) }, opts.create)
  track(opts.threadId, started.then((chat) => {
    if (chat.adoptedId) return adoptNewChat(paneId, opts.threadId, chat.adoptedId, send.id)
    if (chat.state === 'failed') updatePending(opts.threadId, send.id, { state: 'failed', error: asSendFailure(chat.error ?? ''), dismissed: false })
    // Queued for a machine that is away: the bubble stays, with no timeout, until the machine takes it (`watchOutbox`).
    else if (chat.state === 'waiting') updatePending(opts.threadId, send.id, { state: 'waiting', held: !!chat.held, ...(chat.machineId ? { machineId: chat.machineId } : {}) })
    else if (chat.messageId === send.id) updatePending(opts.threadId, send.id, { state: 'accepted' })
    // The list catches up behind the page; nothing waits for it.
    if (localClient() === client) void refreshLists()
  }))
  if (opts.select !== false) void selectPaneThread(paneId, opts.threadId)
  return opts.threadId
}

/** `threads.create` on another machine's client. A machine that is away (or goes away while the call is out) gets the create
 *  through the outbox of the machine the user is at instead, with the same thread and message ids, so the machine that takes it
 *  later answers a repeat from the first delivery. */
export async function createOnMachine(target: Pick<MachineChoice, 'machineId' | 'state'>, params: ThreadsCreateParams & { thread_id: ThreadId }): Promise<Thread | QueuedCreate> {
  if (target.state === 'online') {
    try { return await clientFor(target.machineId).call('threads.create', params) } catch (error) { if (!lostOnTheWay(error, params)) throw error }
  }
  // Too large to queue: hold the chat in this app instead of failing it (`composer/heldChat.ts`).
  // At or under the limit it queues through the outbox exactly as before, app closed or not.
  if (params.message && exceedsQueuedAttachmentLimit(params.message.parts)) return holdCreate(target.machineId, params)
  try {
    const client = need(localClient())
    await readBeforeQueue(client)
    const item = await client.call('outbox.enqueue', { target: target.machineId, operation: queuedCreate(params) })
    return { queued: { outboxId: item.id } }
  } catch (error) {
    // The daemon refused the queue for its attachment limit (its count of what this machine holds
    // can differ from the composer's): hold rather than fail, for that reason only.
    if (isQueuedAttachmentRefusal(error)) return holdCreate(target.machineId, params)
    throw error
  }
}

/** Whether a create to an online machine failed only because the connection went (#534), so the outbox can carry it.
 *  `OfflineError`: the machine was already away. A plain closed connection: dropped before the request went out. A drop
 *  after it went out leaves the outcome unknown, and the queued copy is still safe: the daemon answers a repeat of the
 *  same thread and message ids from the first delivery (`finish_client_create`), so the chat is never made twice. Without
 *  a message id that repeat can't be matched, so the failure shows instead. Anything the daemon answered (a refusal, a
 *  bad project) is not a lost connection and fails as before. */
function lostOnTheWay(error: unknown, params: ThreadsCreateParams): boolean {
  if (!(error instanceof ConnectionClosedError)) return false
  return !isOutcomeUnknown(error) || !!params.message_id
}

/** The chats this window holds for away machines; made on first use, like the hub it watches. */
let heldChats: ReturnType<typeof createHeldChats> | undefined
function holdCreate(machineId: MachineId, params: ThreadsCreateParams & { thread_id: ThreadId }): QueuedCreate {
  heldChats ??= createHeldChats({
    reachable: (id) => machineLive(id),
    onMachinesChanged: (listener) => machineHub().onMachinesChanged(listener),
    copyAttachment: async (id, attachment) => {
      const bytes = await assetBytes(attachment.asset_id)
      if (!bytes) throw new MissingAttachmentError(attachment.name)
      // The same asset id on the target, so the message names it unchanged and a retry after a
      // drop copies nothing twice. No fallback to this machine: the bytes are already here.
      await uploadBytes(attachment.name, attachment.media_type, bytes, undefined, id, { uploadId: attachment.asset_id, noFallback: true })
    },
    create: (id, held) => clientFor(id).call('threads.create', held),
  })
  heldChats.hold(machineId, params, (outcome) => {
    // Delivery or failure through the same bubble a queued send resolves (`composer/outbox.ts`).
    const chat = newChats.heldOutcome(params.thread_id, outcome.state === 'failed' ? { state: 'failed', error: sendFailure(outcome.error) } : outcome)
    if (!chat) {
      // A background start has no bubble to resolve: the list catches up, or the failure is toasted.
      if (outcome.state === 'created') void refreshLists().catch(() => {})
      else void import('../problems/toast.ts').then(({ toastProblem }) => toastProblem(outcome.error, { action: 'start the held chat' })).catch(() => {})
      return
    }
    if (outcome.state === 'created') {
      updatePending(params.thread_id, chat.messageId, { state: 'accepted', held: false })
      void refreshLists().catch(() => {})
    } else {
      updatePending(params.thread_id, chat.messageId, { state: 'failed', held: false, error: sendFailure(outcome.error), dismissed: false })
    }
  })
  return { queued: { held: true } }
}

/** The daemon made the thread under its own id (one that ignores ours): its copy replaces the optimistic one, and a page
 *  still showing ours follows it. */
function adoptNewChat(paneId: string, from: ThreadId, to: ThreadId, sendId: string) {
  // A new chat is made on the machine the user is at.
  const client = localClient()
  // Text typed into the failed chat's composer while its failure showed is carried into the retried
  // chat's composer, never dropped with the old thread id.
  const carried = takeComposerDraft(`thread:${from}`, paneId)
  if (carried && (carried.text.trim() || carried.attachments.length || carried.quotes?.length)) seedComposerDraftFull(`thread:${to}`, carried)
  removePending(from, sendId)
  newChats.forget(from)
  void refreshLists().then(() => {
    if (localClient() === client && getPane(paneId)?.selectedId === from) void selectPaneThread(paneId, to)
  })
}

/** Only a worktree should inherit the remembered base. Without a pick, checkout must use HEAD at send time. */
export function draftBranchParams(useWorktree: boolean, baseBranch?: string | null) {
  return { use_worktree: useWorktree, fresh_base: useWorktree, ...(baseBranch ? { base_branch: baseBranch } : {}) }
}

/** Read the checkout on focus. Only opening the picker also fetches the remotes. */
export async function loadBranches(projectId: ProjectId, machineId?: MachineId, fetch = false) {
  const empty = { projectId, machineId, result: { current: null, branches: [] }, failed: true }
  // A project only an offline machine has: the branch chip waits with no branches instead of failing.
  const pick = () => (machineId ? clientFor(machineId) : projectClient(projectId))
  const client = (() => { try { return need(pick()) } catch { return null } })()
  if (!client) { patch({ branches: empty }); return }
  const current = () => { try { return pick() === client && data.branches?.projectId === projectId && data.branches.machineId === machineId } catch { return false } }
  try {
    const result = await client.call('git.branches', { project_id: projectId, include_remote: true })
    if (pick() !== client) return
    patch({ branches: { projectId, machineId, result, fetching: fetch } })
    if (!fetch) return
  } catch {
    if (pick() !== client) return
    patch({ branches: empty })
    return
  }
  try {
    const result = await client.call('git.branches', { project_id: projectId, include_remote: true, fetch: true })
    if (current()) patch({ branches: { projectId, machineId, result } })
  } catch {
    if (current()) patch((d) => ({ branches: d.branches && { ...d.branches, fetching: false } }))
  }
}

// ---- attachments ----

/** The client of the machine an attachment goes to: another machine's reaches it on its current route (`fetch`). */
function assetsOwner(threadId?: ThreadId, machineId?: MachineId) {
  return machineId ? clientFor(machineId) : rpc(threadId)
}

export interface UploadedAsset {
  id: string
  name: string
  media_type: string
  size: number
  /** The machine the upload landed on when it is not the one asked for: the machine the user is at, when the
   * thread's machine is away. The queued send carries the bytes from there; the draft re-uploads when it returns. */
  uploadedTo?: string
}

/** `uploadFile`: POST the bytes to the daemon's `/assets`. */
export async function uploadPath(path: string, threadId?: ThreadId, machineId?: MachineId): Promise<UploadedAsset> {
  const file = Bun.file(path)
  // A Windows path uses `\`; on other systems a backslash is part of the file's name.
  const name = path.split(process.platform === 'win32' ? /[\\/]/ : '/').pop() || 'file'
  return uploadBytes(name, uploadMediaType(name, file.type), await file.arrayBuffer(), threadId, machineId)
}

/** An attachment uploaded again, to the machine a draft moved to: a pasted image from its data URI, a file from its path. */
export async function uploadAgain(attachment: { name: string; media_type: string; path: string }, threadId?: ThreadId, machineId?: MachineId): Promise<UploadedAsset> {
  const pasted = /^data:[^,]*;base64,/.exec(attachment.path)
  const bytes = pasted ? Buffer.from(attachment.path.slice(pasted[0].length), 'base64') : await Bun.file(attachment.path).arrayBuffer()
  return uploadBytes(attachment.name, attachment.media_type, bytes, threadId, machineId)
}

/** Whether an upload is still on its machine (`GET /assets/{id}`): a restored draft checks before it sends, so an
 *  expired upload is flagged instead of refused mid-send. Anything but a plain "no such asset" counts as present —
 *  a machine that cannot be reached must not flag every attachment. */
export async function assetExists(assetId: string, threadId?: ThreadId, machineId?: MachineId): Promise<boolean> {
  try {
    const response = await assetsOwner(threadId, machineId).fetch(`/assets/${encodeURIComponent(assetId)}`, { method: 'HEAD' })
    return response.status !== 404
  } catch {
    return true
  }
}

/** Pin borrowed draft attachments on their machine (#1877), so reclaim
 * keeps the original file while this draft holds it. True only when the pin
 * landed: an older daemon without the method, or one away, answers false so
 * the caller retries on reconnect instead of remembering a pin that never
 * happened. */
export async function pinBorrowedAssets(assetIds: string[], threadId?: ThreadId, machineId?: MachineId): Promise<boolean> {
  if (!assetIds.length) return true
  try {
    await assetsOwner(threadId, machineId).call('assets.pin', { asset_ids: assetIds })
    return true
  } catch {
    return false
  }
}

/** An upload's bytes from its machine (a media hash works too), or null when it is not there. A restored draft reads
 *  image previews back this way and re-uploads media a sent prompt carried. */
export async function assetBytes(assetId: string, threadId?: ThreadId, machineId?: MachineId): Promise<Uint8Array | null> {
  try {
    const response = await assetsOwner(threadId, machineId).fetch(`/assets/${encodeURIComponent(assetId)}`)
    if (!response.ok) return null
    return new Uint8Array(await response.arrayBuffer())
  } catch {
    return null
  }
}

/** A bounded head of an upload for a text preview: at most `TEXT_PREVIEW_BYTES`, with the file's full size so the
 *  preview can say when it shows only the first part. Null when the upload cannot be read. */
export async function assetTextHead(assetId: string, threadId?: ThreadId, machineId?: MachineId): Promise<{ bytes: Uint8Array; totalSize: number } | null> {
  try {
    const response = await assetsOwner(threadId, machineId).fetch(`/assets/${encodeURIComponent(assetId)}`, { headers: { range: textPreviewRange() } })
    if (!response.ok) return null
    const bytes = new Uint8Array(await response.arrayBuffer())
    const rangeTotal = Number(response.headers.get('content-range')?.split('/')[1])
    const totalSize = Number.isFinite(rangeTotal) && rangeTotal > 0 ? rangeTotal : bytes.length
    return { bytes: bytes.subarray(0, TEXT_PREVIEW_BYTES), totalSize }
  } catch {
    return null
  }
}

/** Clipboard images use the same upload contract as files, without a temporary file. */
export async function uploadBytes(
  name: string,
  mediaType: string,
  bytes: ArrayBuffer | Uint8Array,
  threadId?: ThreadId,
  machineId?: MachineId,
  /** `uploadId`: store under this asset id (a held chat's copy keeps its id, and a retry is the same
   *  upload). `noFallback`: an away machine fails instead of landing the bytes on this one. */
  options?: { uploadId?: string; noFallback?: boolean },
): Promise<UploadedAsset> {
  const post = (client: ReturnType<typeof assetsOwner>) => client.fetch('/assets', {
    method: 'POST',
    headers: {
      origin: 'tauri://localhost',
      'content-type': mediaType,
      'x-koko-filename': name,
      ...(options?.uploadId ? { 'x-koko-upload-id': options.uploadId } : {}),
    },
    body: bytes as BodyInit,
  })
  const owner = assetsOwner(threadId, machineId)
  let response: Response
  let uploadedTo: string | undefined
  try {
    response = await post(owner)
  } catch (e) {
    // The thread's machine is away: the upload lands on the machine the user is at instead, so the draft keeps
    // its attachment and the queued send carries the bytes from there when the machine returns.
    const home = localClient()
    if (!(e instanceof OfflineError) || options?.noFallback || !home || home === owner) throw e
    response = await post(home)
    uploadedTo = ''
  }
  if (!response.ok) {
    const detail = (await response.text()).trim()
    throw new Error(detail || `Upload failed (${response.status})`)
  }
  const asset = (await response.json()) as UploadedAsset
  return uploadedTo === undefined ? asset : { ...asset, uploadedTo }
}
