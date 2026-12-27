// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Main-stage Pal group chat (#248 §3): opens directly in the main conversation canvas just like a 1-on-1 Pal chat,
// with a floating top-center member avatar cluster + frosted name/status chip, a centered group timeline where every
// Pal speaks with its own portrait and name, and a floating bottom composer with @mention autocomplete and Split work.
// Group Settings opens cleanly in an inset Sheet; Group Details lives in the right sidebar (`GroupDetailPane`).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
  type ThreadId,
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
import { COMPOSER_RADIUS } from '../composer/surface.ts'
import { setDock, useDock } from '../dock/store.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { RadioRow } from '../kit/RadioRow.tsx'
import { Sheet } from '../kit/Sheet.tsx'
import { Switch, withAlpha } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuSeparator, muted, Tip } from '../nav/overlay.tsx'
import { frostBackdrop, frostFill, frostHoverFill, raisedFill, raisedRim, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { isPrimary, shortcutLabel } from '../platform/keys.ts'
import { problemSentence } from '../problems/sentence.ts'
import { focusPane, useApp, usePaneAccess, usePaneCompact } from '../state.ts'
import { GUTTER } from '../Transcript.tsx'
import { useMessageColumnWidth } from '../transcript/columnWidth.ts'
import { Shimmer } from '../transcript/motion.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { MemberPicker, REPLY_MODES } from './CreateGroup.tsx'
import { PalField } from './Field.tsx'
import { GroupAvatars } from './GroupsSection.tsx'
import { groupMentionSpoken } from './groupMentionSpoken.ts'
import { GroupBrowserCorner } from '../agentBrowser/CornerView.tsx'
import { openThread } from '../nav/history.ts'
import {
  askDeleteGroup,
  closeGroupSettings,
  continueRound,
  loadTimeline,
  openGroupSettings,
  sendGroupMessage,
  stopRound,
  updateGroup,
  useGroup,
  useGroupsUi,
  useTimeline,
} from './groups.ts'
import { PalAvatar } from './PalAvatar.tsx'
import { openPal, openPalSettings, usePals } from './store.ts'
import { uploadGroupFiles } from './conversations/actions.ts'
import { ComposerAttachments, MessageAttachments, StepFiles } from './conversations/Attachments.tsx'
import { ConversationSettings, type ConversationDraft } from './conversations/ConversationSettings.tsx'
import { PlanCard } from './conversations/PlanCard.tsx'

const SPEAKING_MODES: { value: PalGroupSpeakingMode; title: string; description: string }[] = [
  { value: 'auto', title: 'All at once, then in turns', description: 'A message to everyone gets the first answers together.' },
  { value: 'sequential', title: 'One at a time', description: 'Pals always answer one after another.' },
]

function usePalsById(): Map<PalId, Pal> {
  const pals = usePals((s) => s.pals)
  return useMemo(() => new Map(pals.map((pal) => [pal.id, pal])), [pals])
}

const NO_THREADS: readonly ThreadId[] = []

/** The first Pal of the round that waits for the user, with the conversation it waits in. */
function useWaitingPal(group: PalGroup, pals: Map<PalId, Pal>): { name: string; threadId: ThreadId } | null {
  const threads = group.round?.speaking_threads ?? NO_THREADS
  const threadId = useApp((s) => threads.find((id) => s.threads.find((thread) => thread.id === id)?.status === 'awaiting-approval') ?? null)
  if (!threadId) return null
  return { name: pals.get(group.round!.speaking[threads.indexOf(threadId)]!)?.profile.name ?? 'A Pal', threadId }
}

/** Dock key for a Pal group so the right sidebar toggles cleanly even when no thread is open. */
export const groupDockKey = (groupId: string) => `pal-group:${groupId}`

/** Main-stage Group Chat page — rendered directly inside the workspace canvas like a 1-on-1 Pal chat. */
export function GroupChatPage({ group }: { group: PalGroup }) {
  const pals = usePalsById()
  const gutter = usePaneCompact() ? 20 : GUTTER
  const column = useMessageColumnWidth()
  return (
    <div testId="group-chat" style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, width: '100%', height: '100%' }}>
      <GroupTimeline group={group} pals={pals} gutter={gutter} column={column} />
      <GroupFloatingHeader group={group} pals={pals} />
      <GroupBrowserCorner key={group.id} threads={group.round?.speaking_threads ?? NO_THREADS} dockKey={groupDockKey(group.id)} onOpen={openThread} />
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          display: 'flex',
          justifyContent: 'center',
          paddingLeft: gutter,
          paddingRight: gutter,
          paddingBottom: 16,
          pointerEvents: 'none',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: column, pointerEvents: 'auto' }}>
          <GroupComposer group={group} pals={pals} />
        </div>
      </div>
    </div>
  )
}

/** Floating top-center Group overlay matching PalFloatingHeader: overlapping member avatars + frosted pill chip below. */
function GroupFloatingHeader({ group, pals }: { group: PalGroup; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const dockKey = groupDockKey(group.id)
  const dock = useDock(dockKey)
  const [hover, setHover] = useState(false)
  const speaking = (group.round?.speaking ?? []).map((id) => pals.get(id)?.profile.name).filter((name): name is string => !!name)
  const planner = group.planning ? pals.get(group.planning)?.profile.name ?? 'The organizer' : null
  const waiting = useWaitingPal(group, pals)
  const active = !!planner || !!group.round
  const status = planner
    ? `${planner} is splitting the work…`
    : waiting
      ? `${waiting.name} is waiting for you`
    : group.round
      ? (speaking.length === 0 ? 'The Pals are talking…' : speaking.length === 1 ? `${speaking[0]} is writing…` : `${speaking.join(', ')} are writing…`)
      : null
  const count = group.members.length
  const chipRadius = status ? 14 : 999
  const avatarOccludeRef = useWebOcclusionRef(24)
  const chipOccludeRef = useWebOcclusionRef(chipRadius)
  const chipSolid = dark ? 'rgba(28, 28, 30, 0.88)' : 'rgba(255, 255, 255, 0.9)'
  const chipSolidHover = dark ? 'rgba(38, 38, 41, 0.94)' : 'rgba(248, 248, 250, 0.96)'
  const chipBg = hover
    ? frostHoverFill(g, 'menus', chipSolidHover)
    : frostFill(g, 'menus', chipSolid, 'frostMenu')

  return (
    <div
      testId="group-floating-header"
      style={{
        position: 'absolute',
        top: 10,
        left: 0,
        right: 0,
        display: 'flex',
        justifyContent: 'center',
        pointerEvents: 'none',
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={status ? `${group.name}, ${status}. Open details` : `${group.name} details`}
        testId="group-floating-cluster"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={() => setDock(dockKey, { open: !dock.open })}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setDock(dockKey, { open: !dock.open }) }}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 6,
          cursor: 'pointer',
          pointerEvents: 'auto',
          maxWidth: 380,
        }}
      >
        <div
          ref={avatarOccludeRef}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 999,
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 18, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(0, 0, 0, 0.14)' },
                  ],
                }),
          }}
        >
          <GroupAvatars group={group} size={42} />
        </div>
        <div
          ref={chipOccludeRef}
          testId="group-floating-chip"
          backdrop={frostBackdrop(g, 'menus', chipRadius)}
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 1,
            paddingLeft: 13,
            paddingRight: 13,
            paddingTop: status ? 5 : 4,
            paddingBottom: status ? 6 : 4,
            borderRadius: chipRadius,
            borderWidth: 1,
            borderColor: g.on ? g.frostRim : (hover ? ink(t, dark ? 0.18 : 0.14) : ink(t, dark ? 0.11 : 0.09)),
            backgroundColor: chipBg,
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 18, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.1)' },
                  ],
                }),
            overflow: 'hidden',
            maxWidth: 340,
          }}
        >
          {g.on && <GlassEdge radius={chipRadius} color={g.frostHighlight} />}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}>
            <Label color={t.text} size={12.5} lineHeight={16} weight={600} truncate>{group.name}</Label>
            <Label color={t.textTertiary} size={11.5} lineHeight={15} style={{ flexShrink: 0 }}>{`${count} ${count === 1 ? 'Pal' : 'Pals'}`}</Label>
            {active && <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.link, flexShrink: 0 }} />}
          </div>
          {status && (
            <div testId="group-activity-status" style={{ display: 'flex', minWidth: 0, maxWidth: '100%' }}>
              <Label color={t.textSecondary} size={11} lineHeight={14} truncate>{status}</Label>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function GroupEmptyHero({ group, pals }: { group: PalGroup; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const members = group.members.map((m) => pals.get(m.pal_id)).filter((p): p is Pal => !!p)
  return (
    <div
      testId="group-empty-hero"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 14,
        paddingLeft: 28,
        paddingRight: 28,
        paddingTop: 120,
        paddingBottom: 120,
      }}
    >
      <GroupAvatars group={group} size={56} />
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, maxWidth: 440 }}>
        <Label color={t.text} size={22} lineHeight={28} weight={600}>{group.name}</Label>
        <Label color={t.textSecondary} size={13.5} lineHeight={20} style={{ textAlign: 'center' }}>
          Say hello to the group, or type @ to mention a specific Pal.
        </Label>
      </div>
      {members.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, maxWidth: 480, marginTop: 2 }}>
          {members.map((pal) => (
            <div
              key={pal.id}
              role="button"
              tabIndex={0}
              onClick={() => void openPal(pal)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void openPal(pal) }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                paddingLeft: 5,
                paddingRight: 11,
                paddingTop: 4,
                paddingBottom: 4,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: raisedRim(g, ink(t, dark ? 0.1 : 0.09)),
                backgroundColor: raisedFill(g, ink(t, dark ? 0.04 : 0.03)),
                cursor: 'pointer',
                hover: { backgroundColor: raisedFill(g, ink(t, dark ? 0.08 : 0.06), true) },
              }}
            >
              <PalAvatar pal={pal} size={22} />
              <Label color={t.text} size={12.5} lineHeight={16} weight={500}>{pal.profile.name}</Label>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function GroupTimeline({ group, pals, gutter, column }: { group: PalGroup; pals: Map<PalId, Pal>; gutter: number; column: number }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const timeline = useTimeline(group.id)
  const tail = useRef<PublicInstance | null>(null)
  useEffect(() => { void loadTimeline(group.id) }, [group.id])
  const lastSeq = timeline.messages.length ? timeline.messages[timeline.messages.length - 1]!.seq : 0
  useEffect(() => { if (tail.current) renderer?.scrollIntoView?.(tail.current.id) }, [lastSeq, !!group.round])
  const speaking = (group.round?.speaking ?? []).map((id) => pals.get(id)?.profile.name).filter((name): name is string => !!name)
  const waiting = useWaitingPal(group, pals)
  const continuable = canContinue(group, timeline.messages)
  const keepTalking = keepTalkingLine(group)
  const planner = group.planning ? pals.get(group.planning)?.profile.name ?? 'The organizer' : null

  if (!timeline.loading && timeline.messages.length === 0) {
    return <GroupEmptyHero group={group} pals={pals} />
  }

  return (
    <div testId="group-chat-timeline" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
      <div style={{ display: 'flex', justifyContent: 'center', width: '100%', paddingLeft: gutter, paddingRight: gutter }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%', maxWidth: column, paddingTop: 118, paddingBottom: 132, flexShrink: 0 }}>
          {timeline.hasMore && (
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <Button variant="ghost" size="sm" busy={timeline.loading} testId="group-chat-older" onClick={() => void loadTimeline(group.id, 'older')}>Show earlier messages</Button>
            </div>
          )}
          {timeline.messages.map((message) => <GroupMessageRow key={message.seq} group={group} message={message} pals={pals} />)}
          {planner && (
            <div testId="group-chat-planning" style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 4 }}>
              <Shimmer text={`${planner} is deciding whether to split the work…`} color={muted(t, 0.8)} size={13} lineHeight={18} />
              <div style={{ flexGrow: 1 }} />
              <Button variant="secondary" size="sm" icon={N.stop} testId="group-chat-stop-planning" onClick={() => void stopRound(group)}>Stop</Button>
            </div>
          )}
          {group.round && (
            <div testId="group-chat-round" style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 4 }}>
              <Shimmer
                text={waiting ? `${waiting.name} is waiting for you` : `${keepTalking ? `${keepTalking}. ` : ''}${speaking.length === 0 ? 'The Pals are talking…' : speaking.length === 1 ? `${speaking[0]} is writing…` : `${speaking.join(', ')} are writing…`}`}
                color={muted(t, 0.8)}
                size={13}
                lineHeight={18}
              />
              <div style={{ flexGrow: 1 }} />
              {waiting && <Button variant="primary" size="sm" testId="group-chat-answer" onClick={() => openThread(waiting.threadId)}>{`Answer ${waiting.name}`}</Button>}
              <Button variant="secondary" size="sm" icon={N.stop} testId="group-chat-stop" onClick={() => void stopRound(group)}>Stop</Button>
            </div>
          )}
          {continuable && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
              <Button variant="secondary" size="sm" icon={N.arrowRight} testId="group-chat-continue" onClick={() => void continueRound(group)}>Continue discussion</Button>
            </div>
          )}
          <div ref={(el) => { tail.current = el }} style={{ height: 1 }} />
        </div>
      </div>
    </div>
  )
}

function GroupMessageRow({ group, message, pals }: { group: PalGroup; message: PalGroupMessage; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const kind = message.kind ?? 'message'
  if (kind === 'round_end' || kind === 'plan_end') {
    return (
      <div testId={`group-message-${message.seq}`} style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 4, paddingBottom: 4 }}>
        <div style={{ flexGrow: 1, height: 1, backgroundColor: ink(t, 0.08) }} />
        <Label color={muted(t, 0.55)} size={11.5} weight={500}>{kind === 'plan_end' ? 'Plan finished' : 'Round ended'}</Label>
        <div style={{ flexGrow: 1, height: 1, backgroundColor: ink(t, 0.08) }} />
      </div>
    )
  }
  if (kind === 'plan') return <PlanCard group={group} message={message} pals={pals} />
  if (message.author.kind === 'user') {
    return (
      <div testId={`group-message-${message.seq}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
        {!!message.text && (
          <div style={{ display: 'flex', maxWidth: '78%', paddingLeft: 14, paddingRight: 14, paddingTop: 9, paddingBottom: 9, borderRadius: 16, backgroundColor: ink(t, dark ? 0.09 : 0.065) }}>
            <Label color={t.text} size={14} lineHeight={21}>{message.text}</Label>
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
      <div testId={`group-message-${message.seq}`} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 4 }}>
        {pal && <PalAvatar pal={pal} size={18} />}
        <Label color={muted(t, 0.65)} size={12} lineHeight={17} style={{ flexShrink: 1 }}>{`${name}: ${noticeLine(message.notice, message.text)}`}</Label>
      </div>
    )
  }
  return (
    <div testId={`group-message-${message.seq}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 11, maxWidth: '86%' }}>
      {pal ? (
        <div
          role="button"
          tabIndex={0}
          aria-label={`${name} settings`}
          onClick={() => openPalSettings(pal.id)}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id) }}
          style={{ display: 'flex', flexShrink: 0, marginTop: 2, cursor: 'pointer' }}
        >
          <PalAvatar pal={pal} size={32} />
        </div>
      ) : (
        <div style={{ width: 32, height: 32, flexShrink: 0 }} />
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flexShrink: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, paddingLeft: 2 }}>
          <Label color={t.text} size={12.5} lineHeight={16} weight={600}>{name}</Label>
          {message.plan_id && (
            <div style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 1, paddingBottom: 1, borderRadius: 999, backgroundColor: withAlpha(t.link, dark ? 0.16 : 0.1) }}>
              <Label color={t.link} size={10.5} lineHeight={14} weight={500}>Plan step</Label>
            </div>
          )}
        </div>
        <div
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 9,
            paddingBottom: 10,
            borderRadius: 16,
            borderWidth: 1,
            borderColor: raisedRim(g, ink(t, dark ? 0.08 : 0.07)),
            backgroundColor: raisedFill(g, ink(t, dark ? 0.04 : 0.03)),
            overflow: 'hidden',
          }}
        >
          {g.on && <GlassEdge radius={16} color={g.highlight} />}
          <Label color={t.text} size={14} lineHeight={21}>{message.text ?? ''}</Label>
          <StepFiles files={message.files ?? []} testId={`group-message-${message.seq}-files`} />
        </div>
      </div>
    </div>
  )
}

function GroupComposer({ group, pals }: { group: PalGroup; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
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
  const canSplit = !!text.trim() && !over && !tooMany && !uploading && (!group.plan || (group.plan.status ?? 'proposed') === 'proposed')
  const talking = !!group.round || !!group.planning
  const send = async (splitWork = false) => {
    const body = text.trim()
    if (busy || (splitWork ? !canSplit : !canSend)) return
    const everyone = keepsEveryone(body)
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

  const cardBg = frostFill(g, 'menus', t.v('--popover'), 'frostMenu')

  return (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
      <div testId="group-mention-announcer" role="status" aria-live="polite" aria-label={query && matches ? groupMentionSpoken({ query: query.query, members: matches.members.length, everyone: matches.everyone }) : ''} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {showPicker && matches && (
        <div
          testId="group-mention-picker"
          role="listbox"
          aria-label="Mention a Pal"
          backdrop={frostBackdrop(g, 'menus', 12)}
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            paddingTop: 5,
            paddingBottom: 5,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: g.on ? g.frostRim : t.border,
            backgroundColor: cardBg,
            overflow: 'hidden',
          }}
        >
          {g.on && <GlassEdge radius={12} color={g.frostHighlight} />}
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
      <div
        backdrop={frostBackdrop(g, 'menus', COMPOSER_RADIUS)}
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'flex-end',
          gap: 6,
          paddingLeft: 8,
          paddingRight: 8,
          paddingTop: 7,
          paddingBottom: 7,
          borderRadius: COMPOSER_RADIUS,
          borderWidth: 1,
          borderColor: g.on ? g.frostRim : t.border,
          backgroundColor: cardBg,
          ...(g.on
            ? {}
            : {
                boxShadow: [
                  { offsetX: 0, offsetY: 6, blurRadius: 20, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.08)' },
                ],
              }),
          overflow: 'hidden',
        }}
      >
        {g.on && <GlassEdge radius={COMPOSER_RADIUS} color={g.frostHighlight} />}
        <IconButton icon={G.paperclip} size="md" motion="attachFiles" label="Attach files" disabled={uploading || busy} testId="group-composer-attach" onClick={() => void attach()} />
        <div style={{ flexGrow: 1, minWidth: 0, paddingTop: 5, paddingBottom: 5, paddingLeft: 4, paddingRight: 4 }}>
          <TextArea
            bare
            size="lg"
            label={`Message ${group.name}`}
            placeholder={`Message ${group.name}… Type @ to mention a Pal`}
            value={text}
            minRows={1}
            maxRows={8}
            invalid={over}
            testId="group-composer"
            onChange={setText}
            onKeyDown={(event) => {
              // Enter or ⌘/Ctrl+Enter sends directly; Shift+Enter inserts a newline (matches main Pal chat).
              if (event.key === 'enter' && (isPrimary(event.modifiers) || (!event.modifiers?.shift && !event.modifiers?.alt && !event.modifiers?.ctrl))) {
                event.preventDefault?.()
                void send()
              }
            }}
          />
        </div>
        {group.members.length > 1 && canSplit && (
          <Button variant="ghost" size="sm" disabled={busy} testId="group-composer-split" onClick={() => void send(true)}>
            Split work
          </Button>
        )}
        {talking && !canSend ? (
          <div
            role="button"
            tabIndex={0}
            aria-label="Stop discussion"
            testId="group-composer-stop"
            onClick={() => void stopRound(group)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void stopRound(group) }}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 32,
              height: 32,
              borderRadius: 16,
              backgroundColor: ink(t, dark ? 0.14 : 0.1),
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <Icon source={N.stop} size={13} color={t.text} style={{ pointerEvents: 'none' }} />
          </div>
        ) : (
          <div
            role="button"
            tabIndex={canSend && !busy ? 0 : -1}
            aria-label="Send message"
            aria-disabled={!canSend || busy || undefined}
            testId="group-composer-send"
            onClick={canSend && !busy ? () => void send() : undefined}
            onKeyDown={(e) => { if (canSend && !busy && (e.key === 'enter' || e.key === 'space')) void send() }}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 32,
              height: 32,
              borderRadius: 16,
              backgroundColor: canSend && !busy ? t.text : ink(t, dark ? 0.08 : 0.06),
              cursor: canSend && !busy ? 'pointer' : 'default',
              flexShrink: 0,
              opacity: canSend && !busy ? 1 : 0.5,
            }}
          >
            <Icon source={N.arrowUp} size={15} color={canSend && !busy ? t.surface : t.textTertiary} style={{ pointerEvents: 'none' }} />
          </div>
        )}
      </div>
      {(error || over || tooMany || uploading) && (
        <div style={{ display: 'flex', paddingLeft: 10 }}>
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
      style={{ display: 'flex', alignItems: 'center', gap: 8, height: 30, paddingLeft: 8, paddingRight: 10, marginLeft: 5, marginRight: 5, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.07) } }}
    >
      {pal ? <PalAvatar pal={pal} size={20} /> : <div style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: ink(t, 0.08), display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon source={N.users} size={11} color={t.textSecondary} /></div>}
      <Label color={t.text} size={13} weight={500} style={{ flexGrow: 1 }}>{label}</Label>
      {detail && <Label color={muted(t, 0.65)} size={12}>{detail}</Label>}
    </div>
  )
}

/** Top-right TitleBar controls for a main-stage Pal Group Chat. */
export function GroupTitleActions({ group, size, inSplit }: { group: PalGroup; size: number; inSplit: boolean }) {
  const pane = usePaneAccess()
  const dockKey = groupDockKey(group.id)
  const dock = useDock(dockKey)
  const iconSize = size === 28 ? 'md' : 'sm'
  const talking = !!group.round || !!group.planning
  return (
    <>
      <Menu
        align="end"
        minWidth={204}
        testId="group-actions"
        trigger={(open) => (
          <IconButton
            icon={A.threadActions}
            motion="threadActions"
            label="Group actions"
            glyph={16}
            size={iconSize}
            active={open}
            tabIndex={-1}
            style={{ pointerEvents: 'none' }}
          />
        )}
      >
        <MenuItem id="settings" testId="group-action-settings" icon={N.settings} label="Group settings…" onSelect={() => openGroupSettings(group.id)} />
        {talking && (
          <MenuItem id="stop" testId="group-action-stop" icon={N.stop} label="Stop discussion" onSelect={() => void stopRound(group)} />
        )}
        <MenuSeparator />
        <MenuItem id="delete" testId="group-action-delete" icon={N.trash} label="Delete group…" destructive onSelect={() => askDeleteGroup(group.id)} />
      </Menu>
      {!inSplit && (
        <Tip label={shortcutLabel(`${dock.open ? 'Close' : 'Open'} Group details (⌘J)`)} side="bottom">
          <div style={{ display: 'flex', flexShrink: 0, pointerEvents: 'auto' }}>
            <IconButton
              icon={N.panelRight}
              motion="toggleDock"
              label="Toggle Group details"
              glyph={16}
              size={iconSize}
              active={dock.open}
              testId="dock-toggle"
              onClick={() => {
                focusPane(pane.id)
                setDock(dockKey, { open: !dock.open })
              }}
              style={{ pointerEvents: 'auto' }}
            />
          </div>
        </Tip>
      )}
    </>
  )
}

function DetailCard({ children }: { children: ReactNode }) {
  const t = useTheme()
  const g = useGlass()
  return (
    <div style={{ ...settingsCardStyle(t, g), display: 'flex', flexDirection: 'column', flexShrink: 0, overflow: 'hidden' }}>
      {g.on && <GlassEdge radius={12} color={g.highlight} />}
      {children}
    </div>
  )
}

/** Dedicated right sidebar panel for a Pal Group Chat (replaces coding Dock when Ctrl+J / ⌘J is toggled). */
export function GroupDetailPane({ group, width: _width }: { group: PalGroup; width: number }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const pals = usePalsById()
  const dockKey = groupDockKey(group.id)
  const activeCount = group.members.filter((m) => (m.status ?? 'active') === 'active').length
  const replyLabel = (group.reply_mode ?? 'all') === 'mentioned' ? 'Only @mentioned' : 'Every Pal answers'
  const speakingLabel = (group.speaking_mode ?? 'auto') === 'sequential' ? 'One at a time' : 'All at once, then in turns'
  const organizer = group.organizer_pal_id ? pals.get(group.organizer_pal_id) : undefined

  return (
    <div testId="group-detail-pane" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 40, paddingLeft: 16, paddingRight: 10, flexShrink: 0, borderBottomWidth: 1, borderColor: ink(t, dark ? 0.09 : 0.08) }}>
        <Label color={t.text} size={13} lineHeight={18} weight={600}>Group details</Label>
        <IconButton icon={N.x} label="Close Group details" size="sm" glyph={15} testId="group-detail-close" onClick={() => setDock(dockKey, { open: false })} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflowY: 'scroll', paddingLeft: 16, paddingRight: 16, paddingTop: 16, paddingBottom: 16, gap: 16 }}>
        <DetailCard>
          <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 14, paddingRight: 14, paddingTop: 14, paddingBottom: 14, gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <GroupAvatars group={group} size={36} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
                <Label color={t.text} size={15} lineHeight={20} weight={600} truncate>{group.name}</Label>
                <Label color={t.textSecondary} size={12} lineHeight={16}>{`${activeCount} of ${group.members.length} active`}</Label>
              </div>
            </div>
            <Button variant="primary" size="sm" block icon={N.settings} testId="group-detail-settings" onClick={() => openGroupSettings(group.id)}>
              Edit group settings…
            </Button>
          </div>
        </DetailCard>

        <DetailCard>
          <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12, gap: 8 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={600}>Members</Label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {group.members.map((member) => {
                const pal = pals.get(member.pal_id)
                const active = (member.status ?? 'active') === 'active'
                return (
                  <div
                    key={member.pal_id}
                    role={pal ? 'button' : undefined}
                    tabIndex={pal ? 0 : -1}
                    onClick={pal ? () => void openPal(pal) : undefined}
                    onKeyDown={pal ? (e) => { if (e.key === 'enter' || e.key === 'space') void openPal(pal) } : undefined}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 6,
                      paddingBottom: 6,
                      borderRadius: 8,
                      cursor: pal ? 'pointer' : 'default',
                      ...(pal ? { hover: { backgroundColor: t.hover } } : {}),
                    }}
                  >
                    {pal ? <PalAvatar pal={pal} size={26} /> : <div style={{ width: 26, height: 26 }} />}
                    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                      <Label color={t.text} size={12.5} lineHeight={16} weight={500} truncate>{pal?.profile.name ?? 'A Pal who left'}</Label>
                      {organizer?.id === member.pal_id && (
                        <Label color={t.link} size={11} lineHeight={14}>Organizer</Label>
                      )}
                    </div>
                    <Label color={active ? (dark ? '#40c977' : '#16a34a') : t.textTertiary} size={11} lineHeight={14} weight={500}>
                      {active ? 'Active' : 'Muted'}
                    </Label>
                  </div>
                )
              })}
            </div>
          </div>
        </DetailCard>

        <DetailCard>
          <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12, gap: 10 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={600}>Rules</Label>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <Label color={t.textSecondary} size={12}>Who answers</Label>
              <Label color={t.text} size={12} weight={500}>{replyLabel}</Label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <Label color={t.textSecondary} size={12}>First answers</Label>
              <Label color={t.text} size={12} weight={500}>{speakingLabel}</Label>
            </div>
            {group.group_prompt?.trim() ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 6, borderTopWidth: 1, borderColor: ink(t, 0.07) }}>
                <Label color={t.textSecondary} size={11.5} weight={500}>Group instructions</Label>
                <Label color={t.text} size={12} lineHeight={17}>{group.group_prompt.trim()}</Label>
              </div>
            ) : null}
          </div>
        </DetailCard>
      </div>
    </div>
  )
}

/** Inset Settings Sheet for a Pal Group — opened on demand (never wraps the Group Chat itself). */
export function GroupSettingsSheet() {
  const settingsId = useGroupsUi((s) => s.settings)
  const group = useGroup(settingsId)
  const [shown, setShown] = useState<PalGroup | null>(null)
  if (group && group !== shown) setShown(group)
  const current = group ?? shown
  return (
    <Sheet open={!!settingsId && !!group} onOpenChange={(next) => { if (!next) closeGroupSettings() }} variant="inset" width={600} showCloseButton={false} testId="group-settings-sheet">
      {current && <GroupSettings key={current.id} group={current} onClose={closeGroupSettings} />}
    </Sheet>
  )
}

function GroupSettings({ group, onClose }: { group: PalGroup; onClose: () => void }) {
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
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 20, paddingRight: 16, paddingTop: 14, paddingBottom: 14, flexShrink: 0, borderBottomWidth: 1, borderColor: ink(t, 0.08) }}>
        <GroupAvatars group={group} size={32} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={15.5} lineHeight={20} weight={600} truncate>{name.trim() || group.name}</Label>
          <Label color={t.textSecondary} size={11.5} lineHeight={15}>Group settings</Label>
        </div>
        <IconButton icon={A.closeDialog} label="Close" size="md" testId="group-settings-close" onClick={onClose} />
      </div>
      <div testId="group-settings" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, paddingLeft: 20, paddingRight: 20, paddingTop: 16, paddingBottom: 24, flexShrink: 0 }}>
          <PalField label="Name" problem={problems.name} testId="group-settings-name">
            <TextField label="Name" value={name} invalid={!!problems.name} testId="group-settings-name-input" onChange={touch(setName)} />
          </PalField>
          <PalField label="Pals" problem={problems.members} hint="Changing the Pals stops a discussion in progress." testId="group-settings-members">
            <MemberPicker picked={members.map((member) => member.pal_id)} onChange={pickMembers} testId="group-settings-pal" />
          </PalField>
          {members.length > 0 && (
            <PalField label="Answering" hint="An inactive Pal stays in the group but does not answer." testId="group-settings-active">
              {members.map((member) => (
                <div key={member.pal_id} style={{ display: 'flex', alignItems: 'center', gap: 10, height: 34 }}>
                  {pals.get(member.pal_id) && <PalAvatar pal={pals.get(member.pal_id)!} size={22} />}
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
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 16, flexShrink: 0, borderTopWidth: 1, borderColor: ink(t, 0.08) }}>
        {error ? <Label color={t.red} size={12} truncate style={{ flexGrow: 1 }}>{error}</Label>
          : saved ? <Label color={muted(t, 0.7)} size={12} style={{ flexGrow: 1 }}>Saved</Label>
          : <div style={{ flexGrow: 1 }} />}
        <Button variant="primary" busy={busy} disabled={Object.keys(problems).length > 0 || promptOver} testId="group-settings-save" onClick={() => void save()}>Save</Button>
      </div>
    </div>
  )
}
