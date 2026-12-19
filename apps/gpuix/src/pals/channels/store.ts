// Chat apps for a Pal (#248): its connections, kept fresh by `pals.channels.changed` while the settings drawer shows them, and the
// actions. Tokens go to the daemon once and never come back: a connection says only whether each one is set. A daemon without the
// channel methods answers "method not found": `supported` turns false and the section says chat apps need a newer Koko.
import { useEffect, useSyncExternalStore } from 'react'
import {
  PAL_CHANNELS_CHANGED_NOTIFICATION,
  type PalChannel,
  type PalChannelId,
  type PalChannelProvider,
  type PalChannelTestResult,
  type PalChannelsUpdateParams,
  type PalId,
} from '../../../../../packages/koko-client/src/types.ts'
import { getClient, useApp } from '../../state.ts'
import { isMethodNotFound } from '../store.ts'

export interface ChannelsState {
  /** `null` until the first list answers; `false` on a daemon without chat apps. */
  supported: boolean | null
  channels: PalChannel[]
}

let state: ChannelsState = { supported: null, channels: [] }
const listeners = new Set<() => void>()

function publish(next: Partial<ChannelsState>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

/** Replace the state wholesale (fixtures and tests). */
export const setChannelsState = (next: Partial<ChannelsState>) => publish(next)

export function useChannels<T>(select: (s: ChannelsState) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => select(state))
}

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('Reconnect and try again.')
  return client
}

function put(channel: PalChannel) {
  const index = state.channels.findIndex((candidate) => candidate.id === channel.id)
  const channels = index >= 0 ? state.channels.map((candidate, i) => (i === index ? channel : candidate)) : [...state.channels, channel]
  publish({ channels })
}

let generation = 0

export async function loadChannels(): Promise<void> {
  const client = getClient()
  if (!client) return
  const mine = ++generation
  try {
    const result = await client.call('pals.channels.list', {})
    if (getClient() !== client || mine !== generation) return
    publish({ supported: true, channels: Array.isArray(result.channels) ? result.channels : [] })
  } catch (error) {
    if (getClient() !== client || mine !== generation) return
    if (isMethodNotFound(error)) publish({ supported: false, channels: [] })
  }
}

let reloadTimer: ReturnType<typeof setTimeout> | undefined

/** Follow the connected daemon's chat app connections while mounted (the settings drawer's section). */
export function usePalChannelsFeed() {
  const status = useApp((s) => s.status)
  useEffect(() => {
    const client = getClient()
    if (!client || status !== 'open') return
    void loadChannels()
    const off = client.onNotification(PAL_CHANNELS_CHANGED_NOTIFICATION, () => {
      if (getClient() !== client) return
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => void loadChannels(), 60)
    })
    return () => { off(); clearTimeout(reloadTimer) }
  }, [status])
}

// ---- actions: each throws, so the section can show what went wrong where it happened ----

export async function createChannel(palId: PalId, provider: PalChannelProvider): Promise<PalChannel> {
  const channel = await requireClient().call('pals.channels.create', { pal_id: palId, provider })
  put(channel)
  return channel
}

export async function updateChannel(params: PalChannelsUpdateParams): Promise<PalChannel> {
  const channel = await requireClient().call('pals.channels.update', params)
  put(channel)
  return channel
}

/** Store tokens. Only non-empty fields are sent, so an empty box never removes a saved token. */
export async function saveChannelTokens(channelId: PalChannelId, tokens: { bot?: string; app?: string }): Promise<PalChannel> {
  const bot = tokens.bot?.trim()
  const app = tokens.app?.trim()
  const channel = await requireClient().call('pals.channels.set_secrets', {
    channel_id: channelId,
    ...(bot ? { bot_token: bot } : {}),
    ...(app ? { app_token: app } : {}),
  })
  put(channel)
  return channel
}

export async function testChannel(channelId: PalChannelId): Promise<PalChannelTestResult> {
  return requireClient().call('pals.channels.test', { channel_id: channelId })
}

export async function deleteChannel(channelId: PalChannelId): Promise<void> {
  await requireClient().call('pals.channels.delete', { channel_id: channelId })
  publish({ channels: state.channels.filter((channel) => channel.id !== channelId) })
}
