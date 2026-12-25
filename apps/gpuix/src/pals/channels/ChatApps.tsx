// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// The "Chat apps" section of a Pal's settings drawer (#248): talk to the Pal from Telegram, Discord or Slack. Each connection
// shows its status in plain words, takes its tokens once (they go to the daemon's secret store and never come back), and sets who
// may talk, which chats it may answer in, how it answers in group chats and what guests may do. Short setup steps say what to
// create on each platform; every connection is outbound, so nothing needs a server or a webhook.
import { useEffect, useMemo, useState } from 'react'
import type { Pal, PalChannel, PalChannelProvider, PalChannelsUpdateParams } from '../../../../../packages/koko-client/src/types.ts'
import { PAL_CHANNEL_GUEST_LIMIT_MAX, PAL_CHANNEL_GUEST_LIMIT_MIN } from '../../../../../packages/koko-client/src/types.ts'
import { Button } from '../../kit/Button.tsx'
import { Card } from '../../kit/Card.tsx'
import { TextField } from '../../kit/Field.tsx'
import { NumberField } from '../../kit/NumberField.tsx'
import { RadioRow } from '../../kit/RadioRow.tsx'
import { StatusChip } from '../../kit/StatusChip.tsx'
import { Switch } from '../../kit/Switch.tsx'
import { muted } from '../../nav/overlay.tsx'
import { ProblemLine, failure, type Failure } from '../../problems/Line.tsx'
import { toast } from '../../shell/toasts.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { PalField } from '../Field.tsx'
import {
  AUDIENCES,
  formatIds,
  GROUP_REPLIES,
  GUEST_ACCESS,
  GUEST_NOTE,
  ID_HINTS,
  NO_SERVER_NOTE,
  parseIds,
  PROVIDER_NAME,
  PROVIDERS,
  sameIds,
  SETUP_STEPS,
  statusChip,
  statusLine,
} from './model.ts'
import { createChannel, deleteChannel, saveChannelTokens, testChannel, updateChannel, useChannels, usePalChannelsFeed } from './store.ts'

export function ChatApps({ pal }: { pal: Pal }) {
  const t = useTheme()
  usePalChannelsFeed()
  const supported = useChannels((s) => s.supported)
  const all = useChannels((s) => s.channels)
  const channels = useMemo(() => all.filter((channel) => channel.pal_id === pal.id), [all, pal.id])
  const [adding, setAdding] = useState<PalChannelProvider | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const add = async (provider: PalChannelProvider) => {
    setAdding(provider); setError(null)
    try { await createChannel(pal.id, provider) } catch (e) { setError(failure(`add ${PROVIDER_NAME[provider]}`, e)) } finally { setAdding(null) }
  }
  if (supported === false) {
    return <Label color={muted(t, 0.8)} size={13}>Chat apps need a newer Koko on the computer this Pal lives on.</Label>
  }
  return (
    <div testId="pal-chat-apps" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {channels.map((channel) => <ChannelCard key={channel.id} channel={channel} />)}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {PROVIDERS.map((provider) => (
          <Button key={provider} size="sm" busy={adding === provider} testId={`pal-chat-apps-add-${provider}`} onClick={() => void add(provider)}>
            {`Add ${PROVIDER_NAME[provider]}`}
          </Button>
        ))}
      </div>
      {error && <ProblemLine error={error.error} action={error.action} testId="pal-chat-apps-problem" />}
      <Label color={muted(t, 0.7)} size={12} lineHeight={17}>{NO_SERVER_NOTE}</Label>
    </div>
  )
}

/** One connection: status, tokens, who may talk, how it answers. Every change saves on its own. */
function ChannelCard({ channel }: { channel: PalChannel }) {
  const t = useTheme()
  const name = PROVIDER_NAME[channel.provider]
  const chip = statusChip(channel)
  const hints = ID_HINTS[channel.provider]
  const [error, setError] = useState<Failure | null>(null)
  const [busy, setBusy] = useState<'toggle' | 'test' | 'tokens' | 'delete' | null>(null)
  const [botToken, setBotToken] = useState('')
  const [appToken, setAppToken] = useState('')
  const [owners, setOwners] = useState(formatIds(channel.owner_user_ids))
  const [people, setPeople] = useState(formatIds(channel.allowed_user_ids))
  const [chats, setChats] = useState(formatIds(channel.allowed_chat_ids))
  const [showSteps, setShowSteps] = useState(!channel.enabled && channel.secrets.bot_token !== 'set')
  const [confirmDelete, setConfirmDelete] = useState(false)
  /** What the platform said about the tokens, in the daemon's own plain words. */
  const [testProblem, setTestProblem] = useState('')
  // Another device's edit lands in the boxes the user is not typing in.
  useEffect(() => { setOwners(formatIds(channel.owner_user_ids)) }, [formatIds(channel.owner_user_ids)])
  useEffect(() => { setPeople(formatIds(channel.allowed_user_ids)) }, [formatIds(channel.allowed_user_ids)])
  useEffect(() => { setChats(formatIds(channel.allowed_chat_ids)) }, [formatIds(channel.allowed_chat_ids)])
  useEffect(() => {
    if (!confirmDelete) return
    const timer = setTimeout(() => setConfirmDelete(false), 4000)
    return () => clearTimeout(timer)
  }, [confirmDelete])

  const save = async (patch: Omit<PalChannelsUpdateParams, 'channel_id'>, action: string) => {
    setError(null)
    try { await updateChannel({ channel_id: channel.id, ...patch }) } catch (e) { setError(failure(action, e)) }
  }
  const toggle = async (enabled: boolean) => {
    setBusy('toggle')
    await save({ enabled }, enabled ? `turn on ${name}` : `turn off ${name}`)
    setBusy(null)
  }
  const saveTokens = async () => {
    setBusy('tokens'); setError(null)
    try {
      await saveChannelTokens(channel.id, { bot: botToken, app: appToken })
      setBotToken(''); setAppToken(''); setTestProblem('')
      toast('Saved the token')
    } catch (e) {
      setError(failure('save the token', e))
    } finally {
      setBusy(null)
    }
  }
  const check = async () => {
    setBusy('test'); setError(null); setTestProblem('')
    try {
      const result = await testChannel(channel.id)
      if (result.ok) toast(result.bot_name ? `${name} accepted the tokens for ${result.bot_name}` : `${name} accepted the tokens`)
      else setTestProblem(result.problem ?? `${name} did not accept the tokens.`)
    } catch (e) {
      setError(failure('check the tokens', e))
    } finally {
      setBusy(null)
    }
  }
  const remove = async () => {
    if (!confirmDelete) { setConfirmDelete(true); return }
    setBusy('delete'); setError(null)
    try { await deleteChannel(channel.id); toast(`Removed ${channel.label}`) } catch (e) { setError(failure(`remove ${channel.label}`, e)); setBusy(null) }
  }
  const commitIds = (field: 'owner_user_ids' | 'allowed_user_ids' | 'allowed_chat_ids', text: string, current: string[] | undefined, action: string) => {
    const ids = parseIds(text)
    if (sameIds(ids, current)) return
    const patch: Omit<PalChannelsUpdateParams, 'channel_id'> =
      field === 'owner_user_ids' ? { owner_user_ids: ids } : field === 'allowed_user_ids' ? { allowed_user_ids: ids } : { allowed_chat_ids: ids }
    void save(patch, action)
  }
  const tokensReady = channel.secrets.bot_token === 'set' && (channel.provider !== 'slack' || channel.secrets.app_token === 'set')
  const audience = channel.audience ?? 'owner'

  return (
    <Card testId={`pal-chat-app-${channel.provider}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{channel.label}</Label>
            <StatusChip tone={chip.tone} testId={`pal-chat-app-${channel.provider}-status`}>{chip.label}</StatusChip>
          </div>
          <Label color={channel.status === 'error' && channel.enabled ? t.red : muted(t, 0.75)} size={13} lineHeight={18}>{statusLine(channel)}</Label>
        </div>
        <Switch checked={channel.enabled} onCheckedChange={(enabled) => void toggle(enabled)} aria-label={`Connect ${name}`} testId={`pal-chat-app-${channel.provider}-enabled`} />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div
          role="button" tabIndex={0} aria-label="How to set up"
          testId={`pal-chat-app-${channel.provider}-steps-toggle`}
          onClick={() => setShowSteps(!showSteps)}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setShowSteps(!showSteps) }}
          style={{ display: 'flex', cursor: 'pointer' }}
        >
          <Label color={t.accentBlue} size={13} lineHeight={18}>{showSteps ? 'Hide setup steps' : `How to set up ${name}`}</Label>
        </div>
        {showSteps && (
          <div testId={`pal-chat-app-${channel.provider}-steps`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {SETUP_STEPS[channel.provider].map((step, index) => (
              <Label key={step} color={muted(t, 0.85)} size={13} lineHeight={18}>{`${index + 1}. ${step}`}</Label>
            ))}
          </div>
        )}
      </div>

      <PalField label={channel.provider === 'slack' ? 'Tokens' : 'Bot token'} hint={tokensReady ? 'Saved. Paste a new one to replace it.' : 'Stored only by Koko on this Pal\'s computer.'} testId={`pal-chat-app-${channel.provider}-tokens`}>
        <TextField
          label={channel.provider === 'slack' ? 'Bot token (xoxb-)' : 'Bot token'}
          placeholder={channel.secrets.bot_token === 'set' ? 'Bot token saved' : channel.provider === 'slack' ? 'Bot token (xoxb-)' : 'Paste the bot token'}
          value={botToken}
          mono
          testId={`pal-chat-app-${channel.provider}-bot-token`}
          onChange={setBotToken}
          {...{ secure: true, spellcheck: false, autocomplete: 'off' }}
        />
        {channel.provider === 'slack' && (
          <TextField
            label="App-level token (xapp-)"
            placeholder={channel.secrets.app_token === 'set' ? 'App-level token saved' : 'App-level token (xapp-)'}
            value={appToken}
            mono
            testId="pal-chat-app-slack-app-token"
            onChange={setAppToken}
            {...{ secure: true, spellcheck: false, autocomplete: 'off' }}
          />
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button size="sm" variant="primary" busy={busy === 'tokens'} disabled={!botToken.trim() && !appToken.trim()} testId={`pal-chat-app-${channel.provider}-save-tokens`} onClick={() => void saveTokens()}>Save token</Button>
          <Button size="sm" busy={busy === 'test'} disabled={!tokensReady} testId={`pal-chat-app-${channel.provider}-test`} onClick={() => void check()}>Check tokens</Button>
        </div>
      </PalField>

      <PalField label="Your user id" hint={hints.user} testId={`pal-chat-app-${channel.provider}-owner`}>
        <TextField
          label="Your user id" value={owners} mono testId={`pal-chat-app-${channel.provider}-owner-input`}
          onChange={setOwners}
          onBlur={() => commitIds('owner_user_ids', owners, channel.owner_user_ids, 'save your user id')}
          onSubmit={() => commitIds('owner_user_ids', owners, channel.owner_user_ids, 'save your user id')}
        />
      </PalField>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={500}>Who may talk to the Pal</Label>
        <div role="radiogroup" aria-label="Who may talk to the Pal" style={{ display: 'flex', flexDirection: 'column' }}>
          {AUDIENCES.map((option) => (
            <RadioRow key={option.value} checked={audience === option.value} title={option.title} description={option.description} testId={`pal-chat-app-${channel.provider}-audience-${option.value}`} onSelect={() => void save({ audience: option.value }, 'change who may talk')} />
          ))}
        </div>
      </div>

      {audience !== 'owner' && (
        <PalField label="People who may talk" hint="Their user ids, separated by commas." testId={`pal-chat-app-${channel.provider}-people`}>
          <TextField
            label="People who may talk" value={people} mono testId={`pal-chat-app-${channel.provider}-people-input`}
            onChange={setPeople}
            onBlur={() => commitIds('allowed_user_ids', people, channel.allowed_user_ids, 'save who may talk')}
            onSubmit={() => commitIds('allowed_user_ids', people, channel.allowed_user_ids, 'save who may talk')}
          />
        </PalField>
      )}

      <PalField label="Allowed chats" hint={`${hints.chat} Leave empty to use the Pal yourself in any chat it is in.`} testId={`pal-chat-app-${channel.provider}-chats`}>
        <TextField
          label="Allowed chats" value={chats} mono testId={`pal-chat-app-${channel.provider}-chats-input`}
          onChange={setChats}
          onBlur={() => commitIds('allowed_chat_ids', chats, channel.allowed_chat_ids, 'save the allowed chats')}
          onSubmit={() => commitIds('allowed_chat_ids', chats, channel.allowed_chat_ids, 'save the allowed chats')}
        />
      </PalField>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={500}>In group chats, answer</Label>
        <div role="radiogroup" aria-label="In group chats, answer" style={{ display: 'flex', flexDirection: 'column' }}>
          {GROUP_REPLIES.map((option) => (
            <RadioRow key={option.value} checked={(channel.group_replies ?? 'mentioned') === option.value} title={option.title} description={option.description} testId={`pal-chat-app-${channel.provider}-replies-${option.value}`} onSelect={() => void save({ group_replies: option.value }, 'change how the Pal answers')} />
          ))}
        </div>
      </div>

      {(audience !== 'owner' || (channel.allowed_chat_ids ?? []).length > 0) && (
        <div testId={`pal-chat-app-${channel.provider}-guests`} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Label color={t.text} size={13} lineHeight={18} weight={500}>Guests</Label>
          <Label color={muted(t, 0.75)} size={13} lineHeight={18}>{GUEST_NOTE}</Label>
          <div role="radiogroup" aria-label="What guests may do" style={{ display: 'flex', flexDirection: 'column' }}>
            {GUEST_ACCESS.map((option) => (
              <RadioRow key={option.value} checked={(channel.guest_access ?? 'ask_owner') === option.value} title={option.title} description={option.description} testId={`pal-chat-app-${channel.provider}-guest-${option.value}`} onSelect={() => void save({ guest_access: option.value }, 'change what guests may do')} />
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={14} lineHeight={20} weight={500}>Guests may use its memory</Label>
              <Label color={muted(t, 0.75)} size={13} lineHeight={18}>Only the Pal's own memory, never what it knows about you.</Label>
            </div>
            <Switch checked={!!channel.guest_memory} onCheckedChange={(guest_memory) => void save({ guest_memory }, 'change guest memory')} aria-label="Guests may use its memory" testId={`pal-chat-app-${channel.provider}-guest-memory`} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={14} lineHeight={20} weight={500}>Guest replies in a row</Label>
              <Label color={muted(t, 0.75)} size={13} lineHeight={18}>Then the Pal waits for you to say something in that chat.</Label>
            </div>
            <NumberField
              label="Guest replies in a row"
              value={channel.guest_reply_limit}
              min={PAL_CHANNEL_GUEST_LIMIT_MIN}
              max={PAL_CHANNEL_GUEST_LIMIT_MAX}
              testId={`pal-chat-app-${channel.provider}-guest-limit`}
              onCommit={(guest_reply_limit) => { if (guest_reply_limit !== channel.guest_reply_limit) void save({ guest_reply_limit }, 'change the guest limit') }}
            />
          </div>
        </div>
      )}

      {testProblem && (
        <div testId={`pal-chat-app-${channel.provider}-test-problem`} style={{ display: 'flex' }}>
          <Label color={t.red} size={13} lineHeight={18}>{testProblem}</Label>
        </div>
      )}
      {error && <ProblemLine error={error.error} action={error.action} testId={`pal-chat-app-${channel.provider}-problem`} />}

      <div style={{ display: 'flex', gap: 8 }}>
        {channel.enabled && channel.status === 'error' && (
          <Button size="sm" busy={busy === 'toggle'} testId={`pal-chat-app-${channel.provider}-reconnect`} onClick={() => void toggle(true)}>Reconnect</Button>
        )}
        <div style={{ flexGrow: 1 }} />
        <Button size="sm" variant="secondary" danger busy={busy === 'delete'} testId={`pal-chat-app-${channel.provider}-delete`} onClick={() => void remove()}>
          {confirmDelete ? 'Remove for good' : 'Remove'}
        </Button>
      </div>
    </Card>
  )
}
