// Sent messages with `$skill`, `@file`, `@note`, `@task`, `@thread` and `@plugin` tokens
// (`components/koko/InlineToken.tsx`): each reads as an icon plus an accent-coloured,
// weight-500 label with no box, in place in the sentence. Notes, tasks and threads open
// on click. A skill chip (a `$skill`, a skill-backed command, a plugin mention) caps its
// label and opens the skill definition resolved through the thread's project skill index
// (`skillChip.ts`); a skill that is gone, agent-provided, or on an unreachable machine
// stays inert and its tooltip says why. The sentence is a wrapping row of words so the
// bubble still hugs its text. A word too long for one line (a tracking URL, a key) is
// drawn as short pieces cut after URL punctuation, and every few characters where there
// is none, so the row can wrap inside it, the `overflow-wrap: anywhere` of the desktop
// (ADE-118); one whole-word item would be the row's minimum width and push the text out
// of the bubble.
import { memo, useEffect, useMemo, useState } from 'react'
import { inlineTokenLabel, mentionTokenKind, type InlineTokenKind } from '@/lib/inlineTokenLabel'
import { partToken } from '../../../../packages/koko-client/src/composerTokens.ts'
import { uniqueSkills } from '../../../../packages/koko-client/src/skillSources.ts'
import { createComposerThreadReference } from '../../../../packages/koko-client/src/threadReferences.ts'
import { parseKokoMention } from '../../../../packages/koko-client/src/userInput.ts'
import type { ContentPart, MachineId, ProviderKind, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { tokenIcon } from '../composer/token-icons.ts'
import { Icon } from '../icons.tsx'
import { Tip } from '../nav/overlay.tsx'
import { openNote } from '../notes/store.ts'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { reviewLink } from '../pulls/tabTargets.ts'
import { openPullTab } from '../pulls/openTab.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { goPage, openThread } from '../nav/history.ts'
import { ownProjectId, threadClient, threadClientOrNull, useApp, usePaneAccess, useThreadLive } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { openTask } from '../tasks/store.ts'
import { FONT_UI } from '../theme.ts'
import { truncatedDirectionStyle, useTheme } from '../ui.tsx'
import { resolveWorkspaceFile } from './fileLinks.ts'
import { TEXT } from './kit.tsx'
import { allowOutsideFile } from './outsideFile.ts'
import { isAgentProvidedSkill, openSkillFile, resolveSkillChip, skillChipLabel, skillChipTip, skillIndex, type SkillChipState, type SkillChipTarget } from './skillChip.ts'
import { reportError } from './store.ts'
import { LONG_WORD, wordPieces } from './wordPieces.ts'

type Press = { modifiers?: { ctrl?: boolean; cmd?: boolean } }
function openReview(url: string, event?: Press) {
  if (event?.modifiers?.ctrl || event?.modifiers?.cmd) return openUrl(url)
  void knownPullTarget(url).then(target => target ? openPullTab(target) : openUrl(url)).catch(() => openUrl(url))
}

type Segment = { text: string; url?: string } | { token: string; kind: InlineTokenKind; label: string; open?: (event?: Press) => void; skill?: SkillChipTarget }
const WORD_LIMIT = 400
/** The sentence as text and token segments, as `UserBubble` builds it; null when there is no token to draw. */
export function tokenSegments(parts: readonly ContentPart[]): Segment[] | null {
  const segments: Segment[] = []
  let text = ''
  let any = false
  const flush = () => {
    let start = 0
    for (const match of text.matchAll(/\bhttps:\/\/[^\s<>"\x60]+/gi)) {
      const url = match[0].replace(/[.,;:!?)\]}]+$/, '')
      if (!reviewLink(url)) continue
      if (match.index > start) segments.push({ text: text.slice(start, match.index) })
      segments.push({ text: url, url })
      start = match.index + url.length
      any = true
    }
    if (start < text.length) segments.push({ text: text.slice(start) })
    text = ''
  }
  for (const part of parts) {
    if (part.type === 'text') { text += part.text; continue }
    if (part.type === 'attachment' || part.type === 'image' || part.type === 'media') {
      // The composer places a mentioned file right after its `@image1`.
      const match = /(?:^|\s)(@(?:image|file)\d+)$/.exec(text)
      if (match) {
        const label = match[1]!, start = text.length - label.length
        text = text.slice(0, start); flush()
        segments.push({ token: label, kind: 'attachment', label: label.slice(1) }); any = true
      }
      continue
    }
    const token = part.type === 'thread_reference' ? createComposerThreadReference({ id: part.thread_id, title: part.title, project_id: part.project_id ?? '' }, []).token : partToken(part)
    if (!token) continue
    flush(); any = true
    if (part.type === 'thread_reference') segments.push({ token, kind: 'thread', label: inlineTokenLabel('thread', token), open: () => openThread(part.thread_id) })
    else if (part.type === 'pull_request_reference') segments.push({
      token,
      kind: 'pull',
      label: `#${part.number} ${part.title}`,
      open: event => openReview(part.url, event),
    })
    else if (part.type === 'skill') segments.push({ token, kind: 'skill', label: skillChipLabel(part.name), skill: { name: part.name, path: part.path } })
    else if (part.type === 'mention') {
      const target = parseKokoMention(part.path), kind = mentionTokenKind(part.path)
      // A plugin mention is a skill-backed chip: it opens its definition like a `$skill`. Every other mention kind
      // (note, task, computer, secret, …) keeps its own behaviour.
      if (kind === 'plugin') segments.push({ token, kind, label: skillChipLabel(part.display_name ?? part.name), skill: { name: part.name, path: part.path, plugin: true } })
      else segments.push({ token, kind, label: part.display_name ?? part.name, open: target?.kind === 'note' ? () => openNote(target.id) : target?.kind === 'task' ? () => { goPage('tasks'); openTask(target.id) } : undefined })
    } else segments.push({ token, kind: 'file', label: inlineTokenLabel('file', token) })
  }
  flush()
  if (!any) return null
  // Nodes, not words: a long word draws as one node per piece.
  const words = segments.reduce((n, s) => n + ('text' in s ? s.text.split(/\s+/).reduce((k, w) => k + wordPieces(w).length, 0) : 3), 0)
  return words > WORD_LIMIT ? null : segments
}

const Word = ({ text, color, weight, truncate = false }: { text: string; color: string; weight?: number; truncate?: boolean }) =>
  <text style={{ color, fontSize: TEXT.size, lineHeight: TEXT.lineHeight, fontFamily: FONT_UI, whiteSpace: 'nowrap', userSelect: 'text', ...(weight ? { fontWeight: weight } : {}), ...(truncate ? { overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flexShrink: 1, ...truncatedDirectionStyle(text) } : {}) }}>{text}</text>

/** Words and spaces as separate nodes so a long sentence wraps like running text; a long word as its pieces. */
export function Words({ text, color, weight }: { text: string; color: string; weight?: number }) {
  return <>{text.split(/(\n|[^\S\n]+|\S+)/).filter(Boolean).map((piece, i) => piece === '\n'
    ? <div key={i} style={{ width: '100%', height: 0 }} />
    : piece.length > LONG_WORD && /\S/.test(piece)
      ? wordPieces(piece).map((part, j) => <Word key={`${i}.${j}`} text={part} color={color} weight={weight} />)
      : <Word key={i} text={piece} color={color} weight={weight} />)}</>
}

function Token({ segment, threadId }: { segment: Extract<Segment, { token: string }>; threadId?: ThreadId }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const accent = t.v('--color-accent-blue')
  if (segment.skill) return <SkillToken segment={segment} target={segment.skill} threadId={threadId} />
  const [, first = '', rest = ''] = /^(\S*)([\s\S]*)$/.exec(segment.label) ?? []
  const color = hover && segment.open ? t.link : accent
  return <>
    <div role={segment.open ? 'link' : undefined} testId={`inline-token-${segment.kind}`} onClick={segment.open} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', gap: 3.5, cursor: segment.open ? 'pointer' : 'default', flexShrink: 0 }}>
      <Icon source={tokenIcon(segment.kind, segment.token)} size={13.3} color={accent} />
      <Word text={first} color={color} weight={500} />
    </div>
    {rest && <Words text={rest} color={color} weight={500} />}
  </>
}

/** Where a thread's skill index lives: its own project id on its own machine, for its provider. */
interface SkillContext { projectId: string; kind: ProviderKind; instance: string; machineId?: MachineId }

/**
 * A skill chip: the glyph and capped label every token carries, plus a tooltip and accessible name naming the skill
 * whole. It resolves through the thread's project skill index on the thread's machine; only a resolved definition is
 * a link (click, Enter, Space), everything else is inert and the tooltip explains why.
 */
function SkillToken({ segment, target, threadId }: { segment: Extract<Segment, { token: string }>; target: SkillChipTarget; threadId?: ThreadId }) {
  const t = useTheme()
  const pane = usePaneAccess()
  const [hover, setHover] = useState(false)
  const accent = t.v('--color-accent-blue')
  // The thread record as one primitive, so the chip re-renders only when its index address actually changes. The open
  // thread's project id is its own on its machine; a listed thread of another machine keeps its own in `ownProjectId`.
  const contextKey = useApp((s) => {
    if (!threadId) return ''
    const listed = s.threads.filter((thread) => thread.id === threadId)
    const chosen = listed.find((thread) => (thread.machineId ?? undefined) === (s.selectedId === threadId ? s.selectedMachineId : undefined)) ?? listed[0]
    const open = s.open.thread?.id === threadId ? s.open.thread : null
    if (open) return JSON.stringify([open.project_id, open.provider.kind, open.provider.instance, (s.selectedId === threadId ? s.selectedMachineId : chosen?.machineId) ?? null])
    if (chosen) return JSON.stringify([ownProjectId(chosen), chosen.provider.kind, chosen.provider.instance, chosen.machineId ?? null])
    return ''
  })
  const context = useMemo<SkillContext | null>(() => {
    if (!contextKey) return null
    const [projectId, kind, instance, machineId] = JSON.parse(contextKey) as [string, ProviderKind, string, MachineId | null]
    return { projectId, kind, instance, ...(machineId ? { machineId } : {}) }
  }, [contextKey])
  const live = useThreadLive(threadId, context?.machineId)
  const agent = isAgentProvidedSkill(target.path)
  const key = `${threadId ?? ''}|${contextKey}|${target.plugin ? 'plugin' : 'skill'}|${target.name}|${target.path}`
  const [resolved, setResolved] = useState<{ key: string; state: SkillChipState } | null>(null)
  useEffect(() => {
    if (agent || !threadId || !context) return
    const client = threadClientOrNull(threadId, context.machineId)
    if (!client) { setResolved({ key, state: { kind: 'unavailable' } }); return }
    let current = true
    const indexKey = `${context.machineId ?? 'local'}|${context.projectId}|${context.kind}|${context.instance}`
    void skillIndex(indexKey, () => client
      .call('skills.list', { project_id: context.projectId, provider: context.kind, instance: context.instance, include_other_agents: true })
      .then((result) => uniqueSkills(result.skills)))
      .then((skills) => {
        if (!current) return
        const skill = resolveSkillChip(skills, target)
        setResolved({ key, state: skill ? { kind: 'found', skill } : { kind: 'missing' } })
      })
      .catch(() => { if (current) setResolved({ key, state: { kind: 'unavailable' } }) })
    return () => { current = false }
    // `target` is the segment's own object; its name and path are already in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, threadId, context, key, live])
  const state: SkillChipState = agent ? { kind: 'agent' }
    : resolved?.key === key ? resolved.state
    : !threadId || !context ? { kind: 'unavailable' }
    : { kind: 'checking' }
  const openable = state.kind === 'found'
  const tip = skillChipTip(target.name, state)
  const open = () => {
    if (state.kind !== 'found' || !threadId) return
    const skill = state.skill
    void (async () => {
      const client = threadClient(threadId, context?.machineId)
      if (!client) throw new Error(`Couldn't check the ${target.name} skill file on this thread's machine.`)
      await openSkillFile({
        resolveWorkspace: (path) => resolveWorkspaceFile(client, threadId, path),
        allowOutside: (path) => allowOutsideFile(client, threadId, path),
        openTab: (path) => { openTabFromPane(pane.id, { kind: 'file', path, root: 'thread' }) },
      }, skill)
    })().catch((error) => reportError('Unable to open the skill file', error))
  }
  return <Tip label={tip} size={Math.min(260, 24 + [...segment.label].length * 7)}>
    <div role={openable ? 'link' : undefined} aria-label={tip} tabIndex={0} testId={`inline-token-${segment.kind}`}
      onClick={openable ? open : undefined}
      onKeyDown={openable ? (e: { key?: string; preventDefault?: () => void }) => {
        const pressed = e.key?.toLowerCase()
        if (pressed === 'enter' || pressed === 'space' || e.key === ' ') { e.preventDefault?.(); open() }
      } : undefined}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)} onBlur={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', gap: 3.5, cursor: openable ? 'pointer' : 'default', flexShrink: 1, minWidth: 0 }}>
      <Icon source={tokenIcon(segment.kind, segment.token)} size={13.3} color={accent} />
      <Word text={segment.label} color={hover && openable ? t.link : accent} weight={500} truncate />
    </div>
  </Tip>
}

export const TokenText = memo(function TokenText({ segments, threadId }: { segments: Segment[]; threadId?: ThreadId }) {
  const t = useTheme()
  const body = useMemo(() => segments, [segments])
  return <div testId="token-text" style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}>
    {body.map((segment, i) => {
      if (!('text' in segment)) return <Token key={i} segment={segment} threadId={threadId} />
      const { url } = segment
      if (!url) return <Words key={i} text={segment.text} color={t.text} />
      return wordPieces(url).map((piece, j) => <div key={i + '.' + j} role="link" onClick={e => openReview(url, e)} style={{ cursor: 'pointer' }}>
        <Word text={piece} color={t.link} />
      </div>)
    })}
  </div>
})
