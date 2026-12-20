// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.
//
// A Pal group chat (#248 §3), in a drawer over the workspace: the timeline (your messages, each Pal's with its avatar,
// notices, and the round-end marker with Continue), Stop while the Pals are talking, and a composer whose @ opens a picker
// of the group's Pals that inserts a structured mention, attaches files and can ask the organizer to split the work. A
// plan shows as a card where the organizer proposed it. The Settings view edits the name, the Pals, who answers, how the
// first answers come, the organizer, Keep talking and the group's instructions.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import {
  PAL_GROUP_MESSAGE_MAX_CHARS,
  PAL_GROUP_PROMPT_MAX_CHARS,
  type Pal,
  type PalGroup,
  type PalGroupAttachment,
  type PalGroupMember,
  type PalGroupMessage,
  type PalGroupReplyMode,
  type PalGroupSpeakingMode,
  type PalId,
} from '../../../../packages/koko-client/src/types.ts'
import {
  canContinue,
  EVERYONE_LABEL,
  groupDraftProblems,
  insertMention,
  keepsEveryone,
  keptMentions,
  mentionMatches,
  mentionQuery,
  noticeLine,
  type MentionCandidate,
} from '../../../../packages/koko-client/src/palGroups.ts'
import { charCounter, palCharCount } from '../../../../packages/koko-client/src/pals.ts'
import { addAttachments, attachmentProblem, keepTalkingLine } from '../../../../packages/koko-client/src/palGroupConversations.ts'
import { G } from '../composer/glyphs.ts'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { RadioRow } from '../kit/RadioRow.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Sheet } from '../kit/Sheet.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { muted } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { isPrimary } from '../platform/keys.ts'
import { problemSentence } from '../problems/sentence.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { MemberPicker, REPLY_MODES } from './CreateGroup.tsx'
import { PalField } from './Field.tsx'
import { GroupAvatars } from './GroupsSection.tsx'
import {
  askDeleteGroup,
  closeGroup,
  continueRound,
  loadTimeline,
  openGroup,
  sendGroupMessage,
  stopRound,
  updateGroup,
  useGroup,
  useGroupsUi,
  useTimeline,
} from './groups.ts'
import { PalAvatar } from './PalAvatar.tsx'
import { usePals } from './store.ts'
import { uploadGroupFiles } from './conversations/actions.ts'
import { ComposerAttachments, MessageAttachments, StepFiles } from './conversations/Attachments.tsx'
import { ConversationSettings, type ConversationDraft } from './conversations/ConversationSettings.tsx'
import { PlanCard } from './conversations/PlanCard.tsx'

const SPEAKING_MODES: { value: PalGroupSpeakingMode; title: string; description: string }[] = [
  { value: 'auto', title: 'All at once, then in turns', description: 'A message to everyone gets the first answers together.' },
  { value: 'sequential', title: 'One at a time', description: 'Pals always answer one after another.' },
]

export function GroupChatSheet() {
  const open = useGroupsUi((s) => s.open)
  const group = useGroup(open?.groupId)
  // The drawer keeps its last group while it slides out.
  const [shown, setShown] = useState<PalGroup | null>(null)
  if (group && group !== shown) setShown(group)
  const current = group ?? shown
  return (
    <Sheet open={!!open && !!group} onOpenChange={(next) => { if (!next) closeGroup() }} variant="inset" width={660} testId="group-chat">
      {current && <GroupChatView key={current.id} group={current} view={open?.view ?? 'chat'} />}
    </Sheet>
  )
}

function usePalsById(): Map<PalId, Pal> {
  const pals = usePals((s) => s.pals)
  return useMemo(() => new Map(pals.map((pal) => [pal.id, pal])), [pals])
}

function GroupStatusChip({ label, onClick, testId }: { label: string; onClick: () => void; testId: string }) {
  const t = useTheme()
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onClick() }}
      style={{
        display: 'flex',
        alignItems: 'center',
        height: 22,
        paddingLeft: 9,
        paddingRight: 9,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: ink(t, 0.08),
        backgroundColor: ink(t, 0.04),
        cursor: 'pointer',
        hover: { backgroundColor: ink(t, 0.09) },
      }}
    >
      <Label color={muted(t, 0.85)} size={11} lineHeight={14} weight={500}>{label}</Label>
    </div>
  )
}

function GroupChatView({ group, view }: { group: PalGroup; view: 'chat' | 'settings' }) {
  const t = useTheme()
  const count = group.members.length
  const activeCount = group.members.filter((m) => (m.status ?? 'active') === 'active').length
  const replyLabel = (group.reply_mode ?? 'all') === 'mentioned' ? 'Only @mentioned' : 'Every Pal answers'
  const speakingLabel = (group.speaking_mode ?? 'auto') === 'sequential' ? 'One at a time' : 'All at once, then in turns'
  const goSettings = () => openGroup(group.id, 'settings')
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, paddingLeft: 20, paddingRight: 56, paddingTop: 14, paddingBottom: 10, flexShrink: 0, borderBottomWidth: 1, borderColor: ink(t, 0.06) }}>
        <div
          role="button"
          tabIndex={0}
          aria-label={`${group.name} settings`}
          testId="group-floating-cluster"
          onClick={() => openGroup(group.id, view === 'settings' ? 'chat' : 'settings')}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openGroup(group.id, view === 'settings' ? 'chat' : 'settings') }}
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, cursor: 'pointer' }}
        >
          <GroupAvatars group={group} size={36} />
          <Label color={t.text} size={15.5} lineHeight={20} weight={600} truncate>{group.name}</Label>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
          <GroupStatusChip testId="group-chip-members" label={`${activeCount} / ${count} ${count === 1 ? 'Pal' : 'Pals'} active`} onClick={goSettings} />
          <GroupStatusChip testId="group-chip-reply" label={replyLabel} onClick={goSettings} />
          <GroupStatusChip testId="group-chip-speaking" label={speakingLabel} onClick={goSettings} />
          <Segmented
            size="sm"
            aria-label="View"
            testId="group-chat-view"
            options={[{ value: 'chat', label: 'Chat' }, { value: 'settings', label: 'Settings' }]}
            value={view}
            onChange={(next) => openGroup(group.id, next === 'settings' ? 'settings' : 'chat')}
          />
        </div>
      </div>
      {view === 'settings' ? <GroupSettings group={group} /> : <GroupTimeline group={group} />}
    </div>
  )
}

function GroupTimeline({ group }: { group: PalGroup }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const timeline = useTimeline(group.id)
  const pals = usePalsById()
  const tail = useRef<PublicInstance | null>(null)
  useEffect(() => { void loadTimeline(group.id) }, [group.id])
  const lastSeq = timeline.messages.length ? timeline.messages[timeline.messages.length - 1]!.seq : 0
  // Keep the newest message in view as the timeline grows.
  useEffect(() => { if (tail.current) renderer?.scrollIntoView?.(tail.current.id) }, [lastSeq, !!group.round])
  const speaking = (group.round?.speaking ?? []).map((id) => pals.get(id)?.profile.name).filter((name): name is string => !!name)
  const continuable = canContinue(group, timeline.messages)
  const keepTalking = keepTalkingLine(group)
  const planner = group.planning ? pals.get(group.planning)?.profile.name ?? 'The organizer' : null
  return (
    <>
      <div testId="group-chat-timeline" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 12, flexShrink: 0 }}>
          {timeline.hasMore && (
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <Button variant="ghost" size="sm" busy={timeline.loading} testId="group-chat-older" onClick={() => void loadTimeline(group.id, 'older')}>Show earlier messages</Button>
            </div>
          )}
          {!timeline.loading && timeline.messages.length === 0 && (
            <Label color={muted(t, 0.6)} size={13}>Say hello. Type @ to address one Pal.</Label>
          )}
          {timeline.messages.map((message) => <GroupMessageRow key={message.seq} group={group} message={message} pals={pals} />)}
          {planner && (
            <div testId="group-chat-planning" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Label color={muted(t, 0.7)} size={12} style={{ flexGrow: 1 }}>{`${planner} is deciding whether to split the work…`}</Label>
              <Button variant="secondary" size="sm" icon={N.stop} testId="group-chat-stop-planning" onClick={() => void stopRound(group)}>Stop</Button>
            </div>
          )}
          {group.round && (
            <div testId="group-chat-round" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Label color={muted(t, 0.7)} size={12} style={{ flexGrow: 1 }}>
                {`${keepTalking ? `${keepTalking}. ` : ''}${speaking.length === 0 ? 'The Pals are talking…' : speaking.length === 1 ? `${speaking[0]} is writing…` : `${speaking.join(', ')} are writing…`}`}
              </Label>
              <Button variant="secondary" size="sm" icon={N.stop} testId="group-chat-stop" onClick={() => void stopRound(group)}>Stop</Button>
            </div>
          )}
          {continuable && (
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <Button variant="secondary" size="sm" icon={N.arrowRight} testId="group-chat-continue" onClick={() => void continueRound(group)}>Continue</Button>
            </div>
          )}
          <div ref={(el) => { tail.current = el }} style={{ height: 1 }} />
        </div>
      </div>
      <GroupComposer group={group} pals={pals} />
    </>
  )
}

function GroupMessageRow({ group, message, pals }: { group: PalGroup; message: PalGroupMessage; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const kind = message.kind ?? 'message'
  if (kind === 'round_end' || kind === 'plan_end') {
    return (
      <div testId={`group-message-${message.seq}`} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ flexGrow: 1, height: 1, backgroundColor: ink(t, 0.08) }} />
        <Label color={muted(t, 0.55)} size={11}>{kind === 'plan_end' ? 'Plan finished' : 'Round ended'}</Label>
        <div style={{ flexGrow: 1, height: 1, backgroundColor: ink(t, 0.08) }} />
      </div>
    )
  }
  if (kind === 'plan') return <PlanCard group={group} message={message} pals={pals} />
  if (message.author.kind === 'user') {
    return (
      <div testId={`group-message-${message.seq}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
        {!!message.text && (
          <div style={{ display: 'flex', maxWidth: '82%', paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderRadius: 14, backgroundColor: ink(t, 0.06) }}>
            <Label color={t.text} size={14} lineHeight={20}>{message.text}</Label>
          </div>
        )}
        <MessageAttachments attachments={message.attachments ?? []} testId={`group-message-${message.seq}-attachments`} />
      </div>
    )
  }
  const pal = message.author.kind === 'pal' ? pals.get(message.author.pal_id) : undefined
  const name = pal?.profile.name ?? 'A Pal who left'
  if (kind === 'notice') {
    return (
      <div testId={`group-message-${message.seq}`} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 2 }}>
        {pal && <PalAvatar pal={pal} size={16} />}
        <Label color={muted(t, 0.65)} size={12} lineHeight={17} style={{ flexShrink: 1 }}>{`${name}: ${noticeLine(message.notice, message.text)}`}</Label>
      </div>
    )
  }
  return (
    <div testId={`group-message-${message.seq}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
      {pal ? <PalAvatar pal={pal} size={26} /> : <div style={{ width: 26, height: 26, flexShrink: 0 }} />}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexShrink: 1 }}>
        <Label color={muted(t, 0.8)} size={12} lineHeight={16} weight={600}>{message.plan_id ? `${name} · plan step` : name}</Label>
        <Label color={t.text} size={14} lineHeight={20}>{message.text ?? ''}</Label>
        <StepFiles files={message.files ?? []} testId={`group-message-${message.seq}-files`} />
      </div>
    </div>
  )
}

function GroupComposer({ group, pals }: { group: PalGroup; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<MentionCandidate[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [attachments, setAttachments] = useState<PalGroupAttachment[]>([])
  const [uploading, setUploading] = useState(false)
  const { renderer } = useGpuix()
  const clientId = useRef<string>(crypto.randomUUID())
  const candidates: MentionCandidate[] = useMemo(
    () => group.members.map((member) => pals.get(member.pal_id)).filter((pal): pal is Pal => !!pal).map((pal) => ({ palId: pal.id, name: pal.profile.name.trim() })),
    [group.members, pals],
  )
  const query = mentionQuery(text)
  const matches = query ? mentionMatches(candidates, query.query) : null
  const showPicker = !!query && !!matches && (matches.everyone || matches.members.length > 0)
  const pick = (candidate: MentionCandidate | 'everyone') => {
    if (!query) return
    setText(insertMention(text, query.start, candidate === 'everyone' ? EVERYONE_LABEL : candidate.name))
    if (candidate !== 'everyone' && !picked.some((p) => p.palId === candidate.palId)) setPicked([...picked, candidate])
  }
  const over = palCharCount(text) > PAL_GROUP_MESSAGE_MAX_CHARS
  const tooMany = attachmentProblem(attachments.length)
  const canSend = (!!text.trim() || attachments.length > 0) && !over && !tooMany && !uploading
  // Splitting needs a request and no plan under way.
  const canSplit = !!text.trim() && !over && !tooMany && !uploading && (!group.plan || (group.plan.status ?? 'proposed') === 'proposed')
  const send = async (splitWork = false) => {
    const body = text.trim()
    if (busy || (splitWork ? !canSplit : !canSend)) return
    const everyone = keepsEveryone(body)
    // `@everyone` lists every Pal, so the daemon has someone to ask (a bare broadcast asks nobody).
    const mentions = everyone ? group.members.map((member) => member.pal_id) : keptMentions(body, picked)
    setBusy(true); setError('')
    try {
      await sendGroupMessage(group.id, body, mentions, everyone, clientId.current, { attachments, splitWork })
      clientId.current = crypto.randomUUID()
      setText(''); setPicked([]); setAttachments([])
    } catch (e) {
      setError(problemSentence(e, { action: 'send the message' }))
    } finally {
      setBusy(false)
    }
  }
  const attach = async () => {
    const paths = await renderer?.promptForPaths?.({ files: true, multiple: true, prompt: 'Attach' })
    if (!paths?.length) return
    setUploading(true); setError('')
    try {
      const uploaded = await uploadGroupFiles(paths)
      setAttachments((held) => addAttachments(held, uploaded))
    } catch (e) {
      setError(problemSentence(e, { action: 'attach the file' }))
    } finally {
      setUploading(false)
    }
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 16, flexShrink: 0, borderTopWidth: 1, borderColor: ink(t, 0.06) }}>
      {showPicker && matches && (
        <div testId="group-mention-picker" role="listbox" aria-label="Mention a Pal" style={{ display: 'flex', flexDirection: 'column', gap: 1, paddingTop: 4, paddingBottom: 4, borderRadius: 10, backgroundColor: ink(t, 0.04) }}>
          {matches.everyone && (
            <MentionOption label="Everyone" detail="Every Pal answers" testId="group-mention-everyone" onPick={() => pick('everyone')} />
          )}
          {matches.members.map((candidate) => {
            const pal = pals.get(candidate.palId)
            return <MentionOption key={candidate.palId} label={candidate.name} pal={pal} testId={`group-mention-${candidate.palId}`} onPick={() => pick(candidate)} />
          })}
        </div>
      )}
      <ComposerAttachments attachments={attachments} onRemove={(assetId) => setAttachments((held) => held.filter((a) => a.asset_id !== assetId))} />
      {group.members.length > 1 && (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button variant="ghost" size="sm" disabled={!canSplit || busy} testId="group-composer-split" onClick={() => void send(true)}>Split the work</Button>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, padding: 8, borderRadius: 16, borderWidth: 1, borderColor: ink(t, 0.1), backgroundColor: t.surface }}>
        <IconButton icon={G.paperclip} size="sm" motion="attachFiles" label="Attach files" disabled={uploading || busy} testId="group-composer-attach" onClick={() => void attach()} />
        <div style={{ flexGrow: 1, minWidth: 0 }}>
          <TextArea
            label="Message the group"
            placeholder="Message the group. Type @ to mention a Pal."
            value={text}
            minRows={1}
            maxRows={8}
            invalid={over}
            testId="group-composer"
            onChange={setText}
            onKeyDown={(event) => {
              // ⌘/Ctrl+Enter sends; plain Enter stays a newline.
              if (event.key === 'enter' && isPrimary(event.modifiers)) void send()
            }}
          />
        </div>
        <Button variant="primary" size="sm" busy={busy} disabled={!canSend} kbd="⌘↵" testId="group-composer-send" onClick={() => void send()}>Send</Button>
      </div>
      {(error || over || tooMany || uploading) && (
        <div style={{ display: 'flex', paddingLeft: 4 }}>
          {error ? <Label color={t.red} size={12} truncate>{error}</Label>
            : over ? <Label color={t.red} size={12}>{charCounter(text, PAL_GROUP_MESSAGE_MAX_CHARS)}</Label>
            : tooMany ? <Label color={t.red} size={12}>{tooMany}</Label>
            : <Label color={muted(t, 0.7)} size={12}>Attaching…</Label>}
        </div>
      )}
    </div>
  )
}

function MentionOption({ label, detail, pal, testId, onPick }: { label: string; detail?: string; pal?: Pal; testId: string; onPick: () => void }) {
  const t = useTheme()
  return (
    <div
      testId={testId}
      role="option"
      tabIndex={0}
      aria-label={label}
      onClick={onPick}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onPick() }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, height: 28, paddingLeft: 8, paddingRight: 8, marginLeft: 4, marginRight: 4, borderRadius: 7, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.07) } }}
    >
      {pal ? <PalAvatar pal={pal} size={18} /> : <div style={{ width: 18, height: 18 }} />}
      <Label color={t.text} size={13} style={{ flexGrow: 1 }}>{label}</Label>
      {detail && <Label color={muted(t, 0.6)} size={12}>{detail}</Label>}
    </div>
  )
}

function GroupSettings({ group }: { group: PalGroup }) {
  const t = useTheme()
  const pals = usePalsById()
  const [name, setName] = useState(group.name)
  const [members, setMembers] = useState<PalGroupMember[]>(group.members)
  const [replyMode, setReplyMode] = useState<PalGroupReplyMode>(group.reply_mode ?? 'all')
  const [speakingMode, setSpeakingMode] = useState<PalGroupSpeakingMode>(group.speaking_mode ?? 'auto')
  const [prompt, setPrompt] = useState(group.group_prompt ?? '')
  const [conversation, setConversation] = useState<ConversationDraft>({
    organizer: group.organizer_pal_id ?? null,
    keepTalking: group.keep_talking ?? false,
    autoContinuePlan: group.auto_continue_plan ?? false,
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const problems = groupDraftProblems({ name, palIds: members.map((member) => member.pal_id) })
  const promptOver = palCharCount(prompt) > PAL_GROUP_PROMPT_MAX_CHARS
  const pickMembers = (ids: PalId[]) => {
    setSaved(false)
    setMembers(ids.map((id) => members.find((member) => member.pal_id === id) ?? { pal_id: id, status: 'active' }))
  }
  const setActive = (palId: PalId, active: boolean) => {
    setSaved(false)
    setMembers(members.map((member) => (member.pal_id === palId ? { ...member, status: active ? 'active' : 'inactive' } : member)))
  }
  const save = async () => {
    if (Object.keys(problems).length > 0 || promptOver || busy) return
    setBusy(true); setError(''); setSaved(false)
    try {
      // An organizer who left the group is cleared with it.
      const organizer = conversation.organizer && members.some((member) => member.pal_id === conversation.organizer) ? conversation.organizer : null
      await updateGroup({
        group_id: group.id,
        name: name.trim(),
        members,
        reply_mode: replyMode,
        speaking_mode: speakingMode,
        group_prompt: prompt,
        organizer_pal_id: organizer,
        keep_talking: conversation.keepTalking,
        auto_continue_plan: conversation.autoContinuePlan,
      })
      setSaved(true)
    } catch (e) {
      setError(problemSentence(e, { action: 'save the group' }))
    } finally {
      setBusy(false)
    }
  }
  const touch = <T,>(set: (value: T) => void) => (value: T) => { setSaved(false); set(value) }
  return (
    <>
      <div testId="group-settings" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 24, flexShrink: 0 }}>
          <PalField label="Name" problem={problems.name} testId="group-settings-name">
            <TextField label="Name" value={name} invalid={!!problems.name} testId="group-settings-name-input" onChange={touch(setName)} />
          </PalField>
          <PalField label="Pals" problem={problems.members} hint="Changing the Pals stops a discussion in progress." testId="group-settings-members">
            <MemberPicker picked={members.map((member) => member.pal_id)} onChange={pickMembers} testId="group-settings-pal" />
          </PalField>
          {members.length > 0 && (
            <PalField label="Answering" hint="An inactive Pal stays in the group but does not answer." testId="group-settings-active">
              {members.map((member) => (
                <div key={member.pal_id} style={{ display: 'flex', alignItems: 'center', gap: 10, height: 32 }}>
                  {pals.get(member.pal_id) && <PalAvatar pal={pals.get(member.pal_id)!} size={20} />}
                  <Label color={t.text} size={13} truncate style={{ flexGrow: 1 }}>{pals.get(member.pal_id)?.profile.name ?? 'A Pal who left'}</Label>
                  <Switch checked={(member.status ?? 'active') === 'active'} aria-label={`${pals.get(member.pal_id)?.profile.name ?? 'Pal'} answers`} testId={`group-settings-active-${member.pal_id}`} onCheckedChange={(on) => setActive(member.pal_id, on)} />
                </div>
              ))}
            </PalField>
          )}
          <PalField label="Who answers" testId="group-settings-reply-mode">
            {REPLY_MODES.map((mode) => (
              <RadioRow key={mode.value} checked={replyMode === mode.value} title={mode.title} description={mode.description} testId={`group-settings-reply-${mode.value}`} onSelect={() => touch(setReplyMode)(mode.value)} />
            ))}
          </PalField>
          <PalField label="First answers" testId="group-settings-speaking-mode">
            {SPEAKING_MODES.map((mode) => (
              <RadioRow key={mode.value} checked={speakingMode === mode.value} title={mode.title} description={mode.description} testId={`group-settings-speaking-${mode.value}`} onSelect={() => touch(setSpeakingMode)(mode.value)} />
            ))}
          </PalField>
          <ConversationSettings draft={conversation} members={members} pals={pals} onChange={touch(setConversation)} />
          <PalField
            label="Group instructions"
            counter={prompt ? charCounter(prompt, PAL_GROUP_PROMPT_MAX_CHARS) : undefined}
            over={promptOver}
            hint="Rules every Pal follows in this group, before anything else. They apply to each Pal's next conversation for the group."
            testId="group-settings-prompt"
          >
            <TextArea label="Group instructions" placeholder="Answer in English. Keep replies under five lines." value={prompt} minRows={3} maxRows={12} invalid={promptOver} testId="group-settings-prompt-input" onChange={touch(setPrompt)} />
          </PalField>
          <div style={{ display: 'flex', paddingTop: 8 }}>
            <Button variant="ghost" danger icon={N.trash} testId="group-settings-delete" onClick={() => askDeleteGroup(group.id)}>Delete group…</Button>
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 16, flexShrink: 0 }}>
        {error ? <Label color={t.red} size={12} truncate style={{ flexGrow: 1 }}>{error}</Label>
          : saved ? <Label color={muted(t, 0.7)} size={12} style={{ flexGrow: 1 }}>Saved</Label>
          : <div style={{ flexGrow: 1 }} />}
        <Button variant="primary" busy={busy} disabled={Object.keys(problems).length > 0 || promptOver} testId="group-settings-save" onClick={() => void save()}>Save</Button>
      </div>
    </>
  )
}
