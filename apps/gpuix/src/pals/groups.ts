// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Pal group chats (#248 §3): the groups the sidebar lists and the timeline of each open group, kept fresh by
// `pals.groups.changed` (a grown timeline reads only what came after the last message held), plus the actions and the open
// dialogs. A daemon without the group methods answers "method not found": `supported` turns false and the Groups area hides.
import { useEffect, useSyncExternalStore } from 'react'
import {
  PALS_CHANGED_NOTIFICATION,
  PAL_GROUPS_CHANGED_NOTIFICATION,
  type PalGroup,
  type PalGroupAttachment,
  type PalGroupId,
  type PalGroupMessage,
  type PalGroupsChangedNotification,
  type PalGroupsCreateParams,
  type PalGroupsUpdateParams,
  type PalId,
} from '../../../../packages/koko-client/src/types.ts'
import { mergeMessages } from '../../../../packages/koko-client/src/palGroups.ts'
import { setNav } from '../nav/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient, useApp } from '../state.ts'
import { isMethodNotFound } from './store.ts'

export interface Timeline {
  messages: PalGroupMessage[]
  /** Older messages exist before the first one held. */
  hasMore: boolean
  loading: boolean
}

export interface GroupsState {
  /** `null` until the first `pals.groups.list` answers; `false` on a daemon without groups. */
  supported: boolean | null
  groups: PalGroup[]
  timelines: Record<PalGroupId, Timeline>
}

export interface GroupsUi {
  creating: boolean
  /** The group chat shown in the main conversation stage. */
  open: { groupId: PalGroupId; view: 'chat' | 'settings' } | null
  /** The group whose settings sheet is open. */
  settings: PalGroupId | null
  deleting: PalGroupId | null
}

let state: GroupsState = { supported: null, groups: [], timelines: {} }
let ui: GroupsUi = { creating: false, open: null, settings: null, deleting: null }
const listeners = new Set<() => void>()
const uiListeners = new Set<() => void>()

function publish(next: Partial<GroupsState>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

export function setGroupsUi(patch: Partial<GroupsUi>) {
  ui = { ...ui, ...patch }
  for (const listener of uiListeners) listener()
}

/** Replace the state wholesale (fixtures and tests). */
export const setGroupsState = (next: Partial<GroupsState>) => publish(next)
export const getGroups = () => state
export const getGroupsUi = () => ui

export function useGroups<T>(select: (s: GroupsState) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => select(state))
}

export function useGroupsUi<T>(select: (s: GroupsUi) => T): T {
  return useSyncExternalStore((l) => { uiListeners.add(l); return () => { uiListeners.delete(l) } }, () => select(ui))
}

export const useGroup = (groupId: PalGroupId | null | undefined): PalGroup | undefined =>
  useGroups((s) => (groupId ? s.groups.find((group) => group.id === groupId) : undefined))

const EMPTY_TIMELINE: Timeline = { messages: [], hasMore: false, loading: false }
export const useTimeline = (groupId: PalGroupId | null | undefined): Timeline => useGroups((s) => (groupId ? s.timelines[groupId] ?? EMPTY_TIMELINE : EMPTY_TIMELINE))

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('Reconnect and try again.')
  return client
}

/** Put a group the daemon answered with into the store (plan actions use it too). */
export function putGroup(group: PalGroup) {
  const index = state.groups.findIndex((candidate) => candidate.id === group.id)
  const groups = index >= 0 ? state.groups.map((candidate, i) => (i === index ? group : candidate)) : [group, ...state.groups]
  publish({ groups })
}

function drop(groupId: PalGroupId) {
  const timelines = { ...state.timelines }
  delete timelines[groupId]
  publish({ groups: state.groups.filter((group) => group.id !== groupId), timelines })
  if (ui.open?.groupId === groupId || ui.settings === groupId) {
    setGroupsUi({
      open: ui.open?.groupId === groupId ? null : ui.open,
      settings: ui.settings === groupId ? null : ui.settings,
    })
  }
}

function setTimeline(groupId: PalGroupId, patch: Partial<Timeline>) {
  const current = state.timelines[groupId] ?? EMPTY_TIMELINE
  publish({ timelines: { ...state.timelines, [groupId]: { ...current, ...patch } } })
}

// ---- reading ----

let listGeneration = 0

export async function loadGroups(): Promise<void> {
  const client = getClient()
  if (!client) return
  const generation = ++listGeneration
  try {
    const result = await client.call('pals.groups.list', {})
    if (getClient() !== client || generation !== listGeneration) return
    publish({ supported: true, groups: Array.isArray(result.groups) ? result.groups : [] })
  } catch (error) {
    if (getClient() !== client || generation !== listGeneration) return
    if (isMethodNotFound(error)) publish({ supported: false, groups: [] })
  }
}

/** Read the newest page, an older page (`older`), or what came after the newest message held. */
export async function loadTimeline(groupId: PalGroupId, how: 'newest' | 'older' | 'after' = 'newest'): Promise<void> {
  const client = getClient()
  if (!client) return
  const held = state.timelines[groupId]
  if (how === 'after' && !held) return
  const first = held?.messages[0]?.seq
  const last = held?.messages[held.messages.length - 1]?.seq
  const params = how === 'older' && first ? { group_id: groupId, before_seq: first }
    : how === 'after' && last ? { group_id: groupId, after_seq: last }
    : { group_id: groupId }
  if (how !== 'after') setTimeline(groupId, { loading: true })
  try {
    const page = await client.call('pals.groups.messages', params)
    if (getClient() !== client) return
    const messages = mergeMessages(how === 'newest' ? [] : state.timelines[groupId]?.messages ?? [], page.messages)
    const hasMore = how === 'after' ? state.timelines[groupId]?.hasMore ?? false : page.has_more
    setTimeline(groupId, { messages, hasMore, loading: false })
    // A long burst may need more than one page.
    if (how === 'after' && page.has_more) void loadTimeline(groupId, 'after')
  } catch (error) {
    setTimeline(groupId, { loading: false })
    if (how !== 'after') toastProblem(error, { action: 'read the group chat' })
  }
}

let listTimer: ReturnType<typeof setTimeout> | undefined
function scheduleGroupsReload() {
  clearTimeout(listTimer)
  listTimer = setTimeout(() => void loadGroups(), 60)
}

/** Follow the connected daemon's groups. Mounted once by the Pals layer. */
export function usePalGroupsFeed() {
  const status = useApp((s) => s.status)
  useEffect(() => {
    const client = getClient()
    if (!client || status !== 'open') return
    void loadGroups()
    for (const groupId of Object.keys(state.timelines)) void loadTimeline(groupId)
    const offGroups = client.onNotification(PAL_GROUPS_CHANGED_NOTIFICATION, (params) => {
      if (getClient() !== client) return
      const event = params && typeof params === 'object' ? (params as PalGroupsChangedNotification) : null
      if (event?.deleted) { drop(event.group_id); return }
      scheduleGroupsReload()
      if (event?.seq && state.timelines[event.group_id]) void loadTimeline(event.group_id, 'after')
    })
    // Deleting a Pal takes it out of its groups.
    const offPals = client.onNotification(PALS_CHANGED_NOTIFICATION, () => { if (getClient() === client) scheduleGroupsReload() })
    return () => { offGroups(); offPals(); clearTimeout(listTimer) }
  }, [status])
}

// ---- actions ----

export async function createGroup(params: PalGroupsCreateParams): Promise<PalGroup> {
  const group = await requireClient().call('pals.groups.create', params)
  putGroup(group)
  return group
}

/** Save an edit; throws so the settings view can say what went wrong. */
export async function updateGroup(params: PalGroupsUpdateParams): Promise<PalGroup> {
  const group = await requireClient().call('pals.groups.update', params)
  putGroup(group)
  return group
}

export async function deleteGroup(group: PalGroup): Promise<boolean> {
  try {
    await requireClient().call('pals.groups.delete', { group_id: group.id })
    drop(group.id)
    toast(`Deleted ${group.name}`)
    return true
  } catch (error) {
    toastProblem(error, { action: `delete ${group.name}` })
    return false
  }
}

/** Send a message; a retry of the same send posts once (`client_id`). Throws so the composer keeps the text. `splitWork`
 *  asks the organizer to split the request into a plan. */
export async function sendGroupMessage(
  groupId: PalGroupId,
  text: string,
  mentions: PalId[],
  mentionAll: boolean,
  clientId: string,
  extra: { attachments?: PalGroupAttachment[]; splitWork?: boolean } = {},
): Promise<void> {
  const message = await requireClient().call('pals.groups.send', {
    group_id: groupId,
    text,
    mentions,
    mention_all: mentionAll,
    client_id: clientId,
    ...(extra.attachments?.length ? { attachments: extra.attachments } : {}),
    ...(extra.splitWork ? { split_work: true } : {}),
  })
  setTimeline(groupId, { messages: mergeMessages(state.timelines[groupId]?.messages ?? [], [message]) })
}

export async function continueRound(group: PalGroup): Promise<void> {
  try {
    putGroup(await requireClient().call('pals.groups.continue', { group_id: group.id }))
  } catch (error) {
    toastProblem(error, { action: 'continue the discussion' })
  }
}

export async function stopRound(group: PalGroup): Promise<void> {
  try {
    putGroup(await requireClient().call('pals.groups.stop', { group_id: group.id }))
  } catch (error) {
    toastProblem(error, { action: 'stop the Pals' })
  }
}

// ---- dialogs ----

export const openCreateGroup = () => setGroupsUi({ creating: true })
export const closeCreateGroup = () => setGroupsUi({ creating: false })
export const openGroup = (groupId: PalGroupId, view: 'chat' | 'settings' = 'chat') => {
  setNav({ page: 'home', settingsOpen: false })
  setGroupsUi({ open: { groupId, view: 'chat' }, settings: view === 'settings' ? groupId : null })
}
export const closeGroup = () => {
  if (ui.open || ui.settings) setGroupsUi({ open: null, settings: null })
}
export const openGroupSettings = (groupId: PalGroupId) => setGroupsUi({ settings: groupId })
export const closeGroupSettings = () => setGroupsUi({ settings: null })
export const askDeleteGroup = (groupId: PalGroupId) => setGroupsUi({ deleting: groupId })
export const closeDeleteGroup = () => setGroupsUi({ deleting: null })
