// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Chat apps for a Pal (#248): the words and small rules the "Chat apps" settings section shows. Pure, so node tests run it.
import type {
  PalChannel,
  PalChannelAudience,
  PalChannelGroupReplies,
  PalChannelGuestAccess,
  PalChannelProvider,
} from '../../../../../packages/koko-client/src/types.ts'

export const PROVIDERS: readonly PalChannelProvider[] = ['telegram', 'discord', 'slack']

export const PROVIDER_NAME: Record<PalChannelProvider, string> = { slack: 'Slack', telegram: 'Telegram', discord: 'Discord' }

export type ChannelTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral'

/** The status chip's words and tone. */
export function statusChip(channel: PalChannel): { label: string; tone: ChannelTone } {
  if (!channel.enabled) return { label: 'Off', tone: 'neutral' }
  switch (channel.status) {
    case 'connected': return { label: 'Connected', tone: 'success' }
    case 'connecting': return { label: 'Connecting', tone: 'info' }
    case 'error': return { label: 'Problem', tone: 'danger' }
    default: return { label: 'Stopped', tone: 'warning' }
  }
}

/** The line under the connection's name: what is going on, in plain words. */
export function statusLine(channel: PalChannel): string {
  const name = PROVIDER_NAME[channel.provider]
  const missing = missingTokens(channel)
  if (!channel.enabled) {
    if (missing.length) return `Paste the ${missing.join(' and ')} to connect.`
    if (!(channel.owner_user_ids ?? []).length) return 'Add your own user id, then turn it on.'
    return 'Turned off.'
  }
  if (channel.status_reason) return channel.status_reason
  switch (channel.status) {
    case 'connected': return channel.bot_name ? `Connected to ${name} as ${channel.bot_name}.` : `Connected to ${name}.`
    case 'connecting': return `Connecting to ${name}…`
    case 'error': return `The connection to ${name} has a problem.`
    default: return 'Not connected.'
  }
}

/** The tokens still to paste, as words. */
export function missingTokens(channel: PalChannel): string[] {
  const missing: string[] = []
  if (channel.secrets.bot_token !== 'set') missing.push('bot token')
  if (channel.provider === 'slack' && channel.secrets.app_token !== 'set') missing.push('app-level token')
  return missing
}

/** Ids typed in one box, split at commas, spaces or new lines, without repeats. */
export function parseIds(text: string): string[] {
  const out: string[] = []
  for (const piece of text.split(/[\s,]+/)) {
    const id = piece.trim()
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

export const formatIds = (ids: readonly string[] | undefined): string => (ids ?? []).join(', ')

export const sameIds = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => formatIds(a) === formatIds(b)

export const AUDIENCES: { value: PalChannelAudience; title: string; description: string }[] = [
  { value: 'owner', title: 'Only me', description: 'Messages from anyone else are ignored.' },
  { value: 'listed', title: 'Me and people I list', description: 'Listed people can message the Pal directly and in allowed chats.' },
  { value: 'anyone', title: 'Anyone in allowed chats', description: 'Everyone in the chats below, plus listed people in direct messages.' },
]

export const GROUP_REPLIES: { value: PalChannelGroupReplies; title: string; description: string }[] = [
  { value: 'mentioned', title: 'When mentioned', description: 'In group chats the Pal answers only when someone mentions it or replies to it.' },
  { value: 'ambient', title: 'When it can help', description: 'A quick check decides whether to chime in. When unsure, it stays quiet.' },
]

export const GUEST_ACCESS: { value: PalChannelGuestAccess; title: string; description: string }[] = [
  { value: 'ask_owner', title: 'Ask me first', description: 'Anything that changes or runs something waits for you in Koko.' },
  { value: 'auto', title: 'Automatic', description: 'The agent decides with its own safety checks.' },
  { value: 'same_as_owner', title: 'Same as me', description: 'Guests get the same permissions as your own conversations.' },
]

/** Where each id comes from, for the field hints. */
export const ID_HINTS: Record<PalChannelProvider, { user: string; chat: string }> = {
  telegram: { user: 'Your numeric Telegram user id. @userinfobot tells you yours.', chat: 'Group chat ids start with a minus sign.' },
  discord: { user: 'With Developer Mode on, right-click your name and pick Copy User ID.', chat: 'Right-click a channel and pick Copy Channel ID.' },
  slack: { user: 'Your member id: open your profile, pick More, then Copy member ID.', chat: 'The channel id is at the bottom of the channel details.' },
}

/** Short setup steps: what to create on the platform and which settings to turn on. */
export const SETUP_STEPS: Record<PalChannelProvider, string[]> = {
  telegram: [
    'In Telegram, message @BotFather, send /newbot and follow the steps.',
    'Copy the token BotFather sends and paste it below as the bot token.',
    'Add your own user id below, then turn the connection on and message your bot.',
    'For group chats, add the bot to the group. To let it hear messages that do not mention it, send /setprivacy to BotFather and turn privacy off.',
    'Koko reads messages with long polling. Do not set a webhook for this bot.',
  ],
  discord: [
    'In the Discord Developer Portal, create an application and open its Bot page.',
    'Under Privileged Gateway Intents, turn on Message Content Intent.',
    'Pick Reset Token, copy the token and paste it below as the bot token.',
    'Under OAuth2, URL Generator, pick the bot scope with View Channels, Send Messages and Read Message History, then open the link to add the bot to your server.',
    'Turn on Developer Mode in Discord (Settings, Advanced) to copy user and channel ids.',
  ],
  slack: [
    'At api.slack.com/apps, create an app from scratch in your workspace.',
    'Turn on Socket Mode. Make an app-level token with the connections:write scope and paste it below (it starts with xapp-).',
    'Under OAuth and Permissions, add the bot scopes chat:write, im:history, channels:history, groups:history, mpim:history, users:read, channels:read, groups:read and files:read. Install the app and paste the Bot User OAuth Token (xoxb-).',
    'Under Event Subscriptions, turn events on and add the bot events message.im, message.channels, message.groups and message.mpim. Socket Mode needs no Request URL.',
    'Under App Home, allow people to send messages from the Messages tab. Invite the bot to a channel with /invite.',
  ],
}

/** Every connection is outbound: said once under the steps. */
export const NO_SERVER_NOTE = 'Koko connects out to the chat app from the computer this Pal lives on. You do not need a server, a public address or a webhook.'

export const GUEST_NOTE = 'Guests never see what the Pal knows about you, and cannot read or change its memory unless you allow it below.'
