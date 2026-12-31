// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Koko Pals (#248): the list the sidebar shows, kept fresh by `pals.changed`, and the actions on a Pal. A daemon without the
// Pals methods answers "method not found": `supported` turns false and every Pals surface stays away, with no error shown.
// The open dialogs (create, settings, delete, a memory entry opened from a receipt) are UI state kept here too, so the
// sidebar, the title bar and the transcript can open them without owning them.
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { RpcCallError } from '../../../../packages/koko-client/src/client.ts'
import {
  codes,
  MEMORY_CHANGED_NOTIFICATION,
  PALS_CHANGED_NOTIFICATION,
  type ActivePalConsultation,
  type MemoryChangedNotification,
  type MemoryScope,
  type Pal,
  type PalId,
  type PalLifecycleAction,
  type PalPreset,
  type PalsCreateParams,
  type PalsUpdateParams,
} from '../../../../packages/koko-client/src/types.ts'
import { palForThread, palThreadIds } from '../../../../packages/koko-client/src/pals.ts'
import { openThread } from '../nav/history.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { load, save } from '../shell/persist.ts'
import { clearDeletedPalQuestions, getClient, useApp } from '../state.ts'
import { storeImageBytes } from '../transcript/imageFiles.ts'
import { clientOfComputer, getRemotePals, localMachineId, useRemotePals } from './transfer/remote.ts'

export interface PalsState {
  /** `null` until the first `pals.list` answers; `false` on a daemon without Pals. */
  supported: boolean | null
  pals: Pal[]
  presets: PalPreset[]
  consultations: ActivePalConsultation[]
  /** Every thread a Pal owns, kept out of the ordinary thread lists. */
  threadIds: ReadonlySet<string>
  /** Recently mentioned Pal IDs in MRU order (index 0 is most recent). */
  recentMentionPalIds: PalId[]
}

const NO_TAGS: ActivePalConsultation[] = []

export function useMachineConsultations(machineId?: string | null) {
  const remote = machineId && machineId !== localMachineId()
  const local = usePals(s => remote ? NO_TAGS : s.consultations)
  return useRemotePals(s => remote ? s.consultations.get(machineId!) ?? NO_TAGS : local)
}

export function usePalMachine(pal?: Pal) {
  return useRemotePals(s => pal ? [...s.byMachine].find(([, list]) => list?.includes(pal))?.[0] : undefined)
}

export function useTaggedThreads(palId: PalId, machineId?: string) {
  const consultations = useMachineConsultations(machineId)
  return useMemo(() => {
    const threads = new Map<string, ActivePalConsultation[]>()
    for (const row of consultations) {
      if (row.pal_id !== palId) continue
      const group = threads.get(row.thread_id)
      if (group) group.push(row)
      else threads.set(row.thread_id, [row])
    }
    return threads
  }, [palId, consultations])
}

export function taggedWaitLabel(groups: ReadonlyMap<string, ActivePalConsultation[]>) {
  let question = false
  let approval = false
  for (const rows of groups.values()) for (const row of rows) {
    question ||= row.pending_request === 'question'
    approval ||= row.pending_request === 'approval'
  }
  if (question === approval) return 'Needs your input'
  return question ? 'Waiting for your answer' : 'Needs approval'
}

export function workingIn(count: number) {
  return `Working in ${count} ${count === 1 ? 'thread' : 'threads'}`
}

/** The settings drawer's pages, for deep links (a receipt opens Memory). */
export type PalSettingsPage = 'profile' | 'personality' | 'about-you' | 'memory' | 'model' | 'capabilities' | 'chat-apps' | 'advanced' | 'heartbeat' | 'lifecycle'

export interface PalsUi {
  creating: boolean
  onboarding: boolean
  settings: { palId: PalId; page?: PalSettingsPage } | null
  deleting: PalId | null
  /** A saved memory opened in place from a receipt. */
  entry: { scope: MemoryScope; name: string; title?: string } | null
  /** Whether Pal chat shows raw technical tool/work steps instead of calm companion cards (off by default). */
  showTechnicalSteps: boolean
}

const EMPTY_IDS: ReadonlySet<string> = new Set()
const EMPTY_PALS: Pal[] = []
const RECENT_MENTION_KEY = 'koko.pals.recent_mentions'
const MAX_RECENT_MENTIONS = 20

function loadRecentMentions(): PalId[] {
  const saved = load<unknown>(RECENT_MENTION_KEY, [])
  if (!Array.isArray(saved)) return []
  return saved.filter((id): id is PalId => typeof id === 'string' && id.length > 0).slice(0, MAX_RECENT_MENTIONS)
}

let state: PalsState = { supported: null, pals: [], presets: [], consultations: [], threadIds: EMPTY_IDS, recentMentionPalIds: loadRecentMentions() }
let ui: PalsUi = { creating: false, onboarding: false, settings: null, deleting: null, entry: null, showTechnicalSteps: false }
const listeners = new Set<() => void>()
const uiListeners = new Set<() => void>()

export const getPals = () => state
export const getPalsUi = () => ui

/** Threads of Pals on other computers (`transfer/remote.ts`), kept out of the chat lists with this computer's. */
let remoteThreadIds: ReadonlySet<string> = EMPTY_IDS

function threadIdsOf(pals: Pal[]): ReadonlySet<string> {
  if (!pals.length && !remoteThreadIds.size) return EMPTY_IDS
  const ids = palThreadIds(pals)
  for (const id of remoteThreadIds) ids.add(id)
  return ids
}

function publish(next: Partial<PalsState>) {
  const pals = next.pals ?? state.pals
  state = { ...state, ...next, threadIds: next.pals ? threadIdsOf(pals) : state.threadIds }
  for (const listener of listeners) listener()
}

/** The threads of Pals other computers publish, so their conversations stay out of the ordinary chat lists too. */
export function setRemotePalThreadIds(ids: ReadonlySet<string>) {
  remoteThreadIds = ids
  publish({ pals: state.pals })
}

/** Replace the state wholesale (fixtures and tests). */
export function setPalsState(next: Partial<Omit<PalsState, 'threadIds'>>) {
  publish(next)
}

export function setPalsUi(patch: Partial<PalsUi>) {
  ui = { ...ui, ...patch }
  for (const listener of uiListeners) listener()
}

export function usePals<T>(select: (s: PalsState) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => select(state))
}

export function usePalsUi<T>(select: (s: PalsUi) => T): T {
  return useSyncExternalStore((l) => { uiListeners.add(l); return () => { uiListeners.delete(l) } }, () => select(ui))
}

/** The Pal a thread belongs to, if any (the title bar's Pal header, receipts). */
export function usePalForThread(threadId: string | null | undefined): Pal | undefined {
  const machine = useApp(s => s.selectedMachineId)
  // Settings, model changes and the direct-chat menu act on the local daemon.
  // Remote activity is read separately with useMachinePals in ThreadPage.
  return usePals(s => !machine && threadId && s.threadIds.has(threadId) ? palForThread(s.pals, threadId) : undefined)
}

export const usePal = (palId: PalId | null | undefined): Pal | undefined => usePals((s) => (palId ? s.pals.find((pal) => pal.id === palId) : undefined))

/** Pals owned by the given machine (local Pals when `machineId` is omitted or matches this computer). */
export function machinePals(machineId?: string | null): Pal[] {
  if (!machineId || machineId === localMachineId()) return state.pals
  return getRemotePals().byMachine.get(machineId) ?? EMPTY_PALS
}

/** Reactive Pals list for the given machine (never mixes remote and local Pals). */
export function useMachinePals(machineId?: string | null): Pal[] {
  const isRemote = !!machineId && machineId !== localMachineId()
  const local = usePals((s) => (isRemote ? EMPTY_PALS : s.pals))
  const remote = useRemotePals((s) => (isRemote ? s.byMachine.get(machineId!) ?? EMPTY_PALS : EMPTY_PALS))
  return isRemote ? remote : local
}

/** Look up a Pal by id on its host machine. */
export function usePalOnMachine(palId: PalId | null | undefined, machineId?: string | null): Pal | undefined {
  const pals = useMachinePals(machineId)
  return palId ? pals.find((pal) => pal.id === palId) : undefined
}

/** Record one or more Pal ids as recently mentioned (MRU, persisted). */
export function recordPalMentions(palIds: readonly PalId[]) {
  if (!palIds.length) return
  const next = [...new Set([...palIds.filter(Boolean), ...state.recentMentionPalIds])].slice(0, MAX_RECENT_MENTIONS)
  if (next.length === state.recentMentionPalIds.length && next.every((id, i) => id === state.recentMentionPalIds[i])) return
  save(RECENT_MENTION_KEY, next)
  publish({ recentMentionPalIds: next })
}

export const recordPalMention = (palId: PalId) => recordPalMentions([palId])

export const useRecentMentionPalIds = () => usePals((s) => s.recentMentionPalIds)

export const isMethodNotFound = (error: unknown) => error instanceof RpcCallError && error.code === codes.METHOD_NOT_FOUND
export const isConflict = (error: unknown) => error instanceof RpcCallError && error.code === codes.CONFLICT

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('Reconnect and try again.')
  return client
}

// ---- reading ----

let readGeneration = 0
let reloadTimer: ReturnType<typeof setTimeout> | undefined

/** Read the list once. Any failure but "no such method" keeps the last list and leaves `supported` as it was. */
export async function loadPals(): Promise<void> {
  const client = getClient()
  if (!client) return
  const generation = ++readGeneration
  try {
    const result = await client.call('pals.list', {})
    if (getClient() !== client || generation !== readGeneration) return
    publish({ supported: true, consultations: result.active_consultations ?? [], pals: Array.isArray(result.pals) ? result.pals : [], presets: Array.isArray(result.presets) ? result.presets : [] })
  } catch (error) {
    if (getClient() !== client || generation !== readGeneration) return
    if (isMethodNotFound(error)) publish({ supported: false, pals: [], presets: [], consultations: [] })
  }
}

/** Several notifications in a row read the list once. */
function scheduleReload() {
  clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void loadPals(), 60)
}

const memoryListeners = new Set<(event: MemoryChangedNotification | null) => void>()
/** `memory.changed` from the connection the feed follows; `null` after a reconnect (read everything again). */
export function onMemoryChanged(listener: (event: MemoryChangedNotification | null) => void): () => void {
  memoryListeners.add(listener)
  return () => { memoryListeners.delete(listener) }
}

/** Follow the connected daemon's Pals: read the list on each connection, again on `pals.changed`. Mounted once by the workspace. */
export function usePalsFeed() {
  const status = useApp((s) => s.status)
  useEffect(() => {
    const client = getClient()
    if (!client || status !== 'open') {
      if (state.consultations.length) publish({ consultations: [] })
      return
    }
    void loadPals()
    for (const listener of memoryListeners) listener(null)
    const offPals = client.onNotification(PALS_CHANGED_NOTIFICATION, change => {
      if (getClient() !== client) return
      clearDeletedPalQuestions(change)
      scheduleReload()
    })
    const offMemory = client.onNotification(MEMORY_CHANGED_NOTIFICATION, (params) => {
      if (getClient() !== client) return
      const event = params && typeof params === 'object' ? (params as MemoryChangedNotification) : null
      for (const listener of memoryListeners) listener(event)
    })
    return () => { readGeneration++; offPals(); offMemory(); clearTimeout(reloadTimer) }
  }, [status])
}

/** Put a Pal the daemon returned into the list, so the screen changes before the notification's re-read. */
function put(pal: Pal) {
  const index = state.pals.findIndex((candidate) => candidate.id === pal.id)
  const pals = index >= 0 ? state.pals.map((candidate, i) => (i === index ? pal : candidate)) : [...state.pals, pal]
  publish({ pals })
}

function drop(palId: PalId) {
  publish({ pals: state.pals.filter((pal) => pal.id !== palId) })
}

// ---- actions ----

/** Open a Pal's one continuous conversation. */
export async function openPal(pal: Pal): Promise<void> {
  try {
    const result = await requireClient().call('pals.open', { pal_id: pal.id })
    put(result.pal)
    openThread(result.thread_id)
  } catch (error) {
    toastProblem(error, { action: `open ${pal.profile.name}` })
  }
}

export async function setPalFlags(pal: Pal, flags: { hidden?: boolean; pinned?: boolean }): Promise<void> {
  try {
    put(await requireClient().call('pals.set_flags', { pal_id: pal.id, ...flags }))
  } catch (error) {
    const verb = flags.pinned !== undefined ? (flags.pinned ? 'pin' : 'unpin') : flags.hidden ? 'hide' : 'show'
    toastProblem(error, { action: `${verb} ${pal.profile.name}` })
  }
}

export async function duplicatePal(pal: Pal): Promise<void> {
  try {
    const copy = await requireClient().call('pals.duplicate', { pal_id: pal.id })
    put(copy)
    toast(`Made ${copy.profile.name}`)
  } catch (error) {
    toastProblem(error, { action: `duplicate ${pal.profile.name}` })
  }
}

export async function deletePal(pal: Pal, keepThreads: boolean): Promise<boolean> {
  try {
    await requireClient().call('pals.delete', { pal_id: pal.id, confirm: true, keep_threads: keepThreads })
    drop(pal.id)
    if (ui.settings?.palId === pal.id) setPalsUi({ settings: null })
    toast(`Deleted ${pal.profile.name}`)
    return true
  } catch (error) {
    toastProblem(error, { action: `delete ${pal.profile.name}` })
    return false
  }
}

export async function palLifecycle(pal: Pal, action: PalLifecycleAction): Promise<Pal | null> {
  try {
    const next = await requireClient().call('pals.lifecycle', { pal_id: pal.id, action })
    put(next)
    return next
  } catch (error) {
    toastProblem(error, { action: `${action} ${pal.profile.name}` })
    return null
  }
}

/**
 * Create a Pal, set its uploaded image if it has one, and open it. Throws so the dialog can keep its fields. It is made on the
 * computer the Pals list shows (`transfer/remote.ts`); that computer still decides what is allowed.
 */
export async function createPal(params: PalsCreateParams, image: { mime: string; data_base64: string } | null): Promise<Pal> {
  const elsewhere = getRemotePals().selected
  const client = elsewhere ? clientOfComputer(elsewhere) : requireClient()
  let pal = await client.call('pals.create', params)
  if (!elsewhere) put(pal)
  if (image) {
    try {
      pal = await client.call('pals.avatar.set', { pal_id: pal.id, expected_version: pal.version, ...image })
      if (!elsewhere) put(pal)
    } catch (error) {
      toastProblem(error, { action: `set ${pal.profile.name}'s picture` })
    }
  }
  return pal
}

/** Save an update; a stale version throws the conflict for the drawer to rebase. */
export async function updatePal(params: PalsUpdateParams): Promise<Pal> {
  const pal = await requireClient().call('pals.update', params)
  put(pal)
  return pal
}

/** Whether this Pal may use the browser, on top of the setting for every agent. */
export async function setPalBrowser(pal: Pal, browser: boolean): Promise<void> {
  try {
    await updatePal({ pal_id: pal.id, expected_version: pal.version, capabilities: { ...pal.profile.capabilities, browser } })
  } catch (error) {
    toastProblem(error, { action: `change ${pal.profile.name}` })
  }
}

export async function setPalAvatarImage(pal: Pal, image: { mime: string; data_base64: string }): Promise<Pal> {
  const next = await requireClient().call('pals.avatar.set', { pal_id: pal.id, expected_version: pal.version, ...image })
  put(next)
  return next
}

/** Read one Pal again (after a conflict). */
export async function readPal(palId: PalId): Promise<Pal> {
  const pal = await requireClient().call('pals.get', { pal_id: palId })
  put(pal)
  return pal
}

// ---- dialogs ----

export const openCreatePal = () => setPalsUi({ creating: true })
export const closeCreatePal = () => setPalsUi({ creating: false })
export const openPalOnboarding = () => setPalsUi({ onboarding: true })
export const closePalOnboarding = () => setPalsUi({ onboarding: false })
export const openPalSettings = (palId: PalId, page?: PalSettingsPage) => setPalsUi({ settings: { palId, page } })
export const closePalSettings = () => setPalsUi({ settings: null })
export const askDeletePal = (palId: PalId) => setPalsUi({ deleting: palId })
export const closeDeletePal = () => setPalsUi({ deleting: null })
export const openMemoryEntry = (entry: PalsUi['entry']) => setPalsUi({ entry })
export const closeMemoryEntry = () => setPalsUi({ entry: null })
export const togglePalTechnicalSteps = () => setPalsUi({ showTechnicalSteps: !ui.showTechnicalSteps })

// ---- the avatar image ----

/** Image files by `palId:revision`: read once with `pals.avatar.get`, then painted from the shared image cache. */
const avatarFiles = new Map<string, Promise<string | null>>()
const MAX_AVATARS = 200

function avatarFile(palId: PalId, revision: number, machineId?: string): Promise<string | null> {
  const key = `${machineId ?? ''}:${palId}:${revision}`
  let pending = avatarFiles.get(key)
  if (!pending) {
    if (!machineId && !getClient()) return Promise.resolve(null)
    // `clientOfComputer` throws while that computer is away: inside the chain, so it reads as no picture yet.
    pending = Promise.resolve().then(() => clientOfComputer(machineId ?? null).call('pals.avatar.get', { pal_id: palId }))
      .then((image) => storeImageBytes(new Uint8Array(Buffer.from(image.data_base64, 'base64')), image.mime))
      .catch(() => { avatarFiles.delete(key); return null })
    avatarFiles.set(key, pending)
    if (avatarFiles.size > MAX_AVATARS) avatarFiles.delete(avatarFiles.keys().next().value!)
  }
  return pending
}

/** The picture of a Pal whose avatar is an uploaded image, or null while it loads and for other avatars. */
export function usePalAvatarFile(pal: Pal | null | undefined, machineId?: string): string | null {
  const avatar = pal?.profile.avatar
  const key = pal && avatar?.kind === 'image' ? `${machineId ?? ''}:${pal.id}:${avatar.revision}` : ''
  const [shown, setShown] = useState<{ key: string; file: string | null } | null>(null)
  useEffect(() => {
    if (!key || !pal || avatar?.kind !== 'image') return
    let alive = true
    void avatarFile(pal.id, avatar.revision, machineId).then((file) => { if (alive) setShown({ key, file }) })
    return () => { alive = false }
  }, [key])
  return shown?.key === key ? shown.file : null
}

export async function changeHeartbeat(pal: Pal, action: import('../../../../packages/koko-client/src/types.ts').HeartbeatAction) {
  try {
    put(await requireClient().call('pals.heartbeat', { pal_id: pal.id, revision: pal.heartbeat?.revision ?? 0, ...action }))
    return true
  } catch (error) {
    toastProblem(error, { action: 'update heartbeat' })
    return false
  }
}
