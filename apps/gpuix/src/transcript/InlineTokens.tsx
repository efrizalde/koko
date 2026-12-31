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
import { memo, useMemo, useState } from 'react'
import { inlineTokenLabel, mentionTokenKind, type InlineTokenKind } from '@/lib/inlineTokenLabel'
import { partToken } from '../../../../packages/koko-client/src/composerTokens.ts'
import { createComposerThreadReference } from '../../../../packages/koko-client/src/threadReferences.ts'
import { parseKokoMention } from '../../../../packages/koko-client/src/userInput.ts'
import type { ContentPart, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { isPdfAttachment, isTextAttachment } from '../../../../packages/koko-client/src/mediaTypes.ts'
import { trailingAttachmentLabel } from '../composer/attached.ts'
import { tokenText } from '../composer/token-text.ts'
import { pasteInk, tokenIcon } from '../composer/token-icons.ts'
import { Icon } from '../icons.tsx'
import { Tip } from '../nav/overlay.tsx'
import { openNote } from '../notes/store.ts'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { reviewLink } from '../pulls/tabTargets.ts'
import { openPullTab } from '../pulls/openTab.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { goPage, openThread } from '../nav/history.ts'
import { machineOfThreadId, usePaneAccess } from '../state.ts'
import { openTask } from '../tasks/store.ts'
import { PalAvatar, PalAvatarView } from '../pals/PalAvatar.tsx'
import { openPalSettings, usePalOnMachine } from '../pals/store.ts'
import { FONT_UI } from '../theme.ts'
import { alpha } from './kit.tsx'
import { truncatedDirectionStyle, useTheme } from '../ui.tsx'
import { TEXT } from './kit.tsx'
import { openSkillPage, useResolvedSkill } from '../skills/threadSkills.ts'
import { skillChipLabel, skillChipTip, type SkillChipTarget } from './skillChip.ts'
import { LONG_WORD, wordPieces } from './wordPieces.ts'

type Press = { modifiers?: { ctrl?: boolean; cmd?: boolean } }
function openReview(url: string, event?: Press) {
  if (event?.modifiers?.ctrl || event?.modifiers?.cmd) return openUrl(url)
  void knownPullTarget(url).then(target => target ? openPullTab(target) : openUrl(url)).catch(() => openUrl(url))
}

type AttachmentPreview = { assetId: string; name: string; size: number; pdf?: boolean }
type Segment = { text: string; url?: string } | { token: string; kind: InlineTokenKind; label: string; palId?: string; open?: (event?: Press) => void; skill?: SkillChipTarget; filePart?: Extract<ContentPart, { type: 'attachment' }>; imagePart?: ContentPart; attachment?: AttachmentPreview }
/** Each referenced upload gets one square in first-use order, even if its chip repeats. */
export function inlinePreviews(segments: readonly Segment[] | null) {
  const images = new Set<ContentPart>(), files = new Set<string>()
  const cards = new Map<string, Extract<Segment, { token: string }>>()
  for (const segment of segments ?? []) {
    if (!('token' in segment)) continue
    if (segment.imagePart || segment.attachment || segment.filePart) cards.set(segment.token, segment)
    if (segment.imagePart) images.add(segment.imagePart)
    if (segment.filePart) files.add(segment.filePart.asset_id)
    if (segment.attachment) files.add(segment.attachment.assetId)
  }
  return { images, files, cards: [...cards.values()] }
}

const WORD_LIMIT = 400
/** The sentence as text and token segments, as `UserBubble` builds it; null when there is no token to draw. */
export function tokenSegments(parts: readonly ContentPart[], openImage?: (part: ContentPart) => void): Segment[] | null {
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
  // The wire places each asset once. Later mentions reuse that first binding.
  const bound = new Map<string, Extract<Segment, { token: string }>>()
  for (const part of parts) {
    if (part.type === 'text') {
      if (!bound.size || !part.text.includes('@')) { text += part.text; continue }
      const { spans } = tokenText(part.text, [...bound.values()])
      let at = 0
      for (const span of spans) {
        text += part.text.slice(at, span.sourceStart)
        flush()
        segments.push(bound.get(span.token)!)
        at = span.sourceEnd
      }
      text += part.text.slice(at)
      continue
    }
    if (part.type === 'attachment' || part.type === 'image' || part.type === 'media') {
      const label = trailingAttachmentLabel(text)
      if (label) {
        const token = '@' + label
        const prefix = label.replace(/\d+$/, '')
        const image = part.type === 'image'
          || (part.type === 'media' && part.media.mime.startsWith('image/'))
          || (part.type === 'attachment' && part.media_type.startsWith('image/'))
        if (image !== (prefix === 'image')) continue
        const pdf = (part.type === 'attachment' && isPdfAttachment(part.name, part.media_type))
          || (part.type === 'media' && isPdfAttachment('', part.media.mime))
        const attachment = part.type === 'attachment' && (isTextAttachment(part.name, part.media_type) || pdf)
          ? { assetId: part.asset_id, name: part.name, size: part.size, ...(pdf ? { pdf: true } : {}) }
          : part.type === 'media' && pdf
            ? { assetId: part.media.hash, name: 'Document.pdf', size: 0, pdf: true }
            : undefined
        if (prefix === 'pasted' && !attachment) continue
        text = text.slice(0, -token.length)
        flush()
        const segment = { token, kind: 'attachment' as const, label, ...(attachment ? { attachment } : {}),
          ...(prefix === 'file' && !attachment && part.type === 'attachment' ? { filePart: part } : {}),
          ...(image && openImage ? { imagePart: part, open: () => openImage(part) } : {}) }
        bound.set(token, segment)
        segments.push(segment)
        any = true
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
      else if (target?.kind === 'pal') segments.push({ token, kind: 'pal', label: part.display_name ?? part.name, palId: target.id })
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

function PalToken({ segment, threadId }: { segment: Extract<Segment, { token: string }>; threadId?: ThreadId }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const accent = t.v('--color-accent-blue')
  const machineId = threadId ? machineOfThreadId(threadId) : undefined
  const pal = usePalOnMachine(segment.palId, machineId)
  const label = pal?.profile.name || segment.label || 'Pal'
  const [, first = '', rest = ''] = /^(\S*)([\s\S]*)$/.exec(label) ?? []
  const open = pal ? () => openPalSettings(pal.id) : undefined
  const color = hover && open ? t.link : accent
  return <>
    <div
      role={open ? 'button' : undefined}
      tabIndex={open ? 0 : undefined}
      aria-label={pal ? `Open ${label} details` : `${label} (deleted Pal)`}
      testId="inline-token-pal"
      onClick={open}
      onKeyDown={open ? (e: { key?: string; preventDefault?: () => void }) => {
        const pressed = e.key?.toLowerCase()
        if (pressed === 'enter' || pressed === 'space' || e.key === ' ') { e.preventDefault?.(); open() }
      } : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: open ? 'pointer' : 'default', flexShrink: 0 }}
    >
      {pal ? (
        <PalAvatar pal={pal} machineId={machineId} size={14} />
      ) : (
        <PalAvatarView avatar={null} name={label} seed={segment.palId ?? label} size={14} />
      )}
      <Word text={first} color={color} weight={500} />
    </div>
    {rest && <Words text={rest} color={color} weight={500} />}
  </>
}

function Token({ segment, threadId, onOpenAttachment }: { segment: Extract<Segment, { token: string }>; threadId?: ThreadId; onOpenAttachment?: (attachment: AttachmentPreview) => void }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const accent = t.v('--color-accent-blue')
  if (segment.kind === 'pal' && segment.palId) return <PalToken segment={segment} threadId={threadId} />
  if (segment.skill) return <SkillToken segment={segment} target={segment.skill} threadId={threadId} />
  const [, first = '', rest = ''] = /^(\S*)([\s\S]*)$/.exec(segment.label) ?? []
  const open = segment.open ?? (segment.attachment && onOpenAttachment ? () => onOpenAttachment(segment.attachment!) : undefined)
  if (segment.kind === 'attachment') {
    const ink = pasteInk(t)
    return <div testId="inline-token-attachment" role={open ? 'button' : undefined} tabIndex={open ? 0 : undefined} aria-label={open ? 'Preview ' + (segment.attachment?.name ?? segment.token) : undefined}
      onClick={open} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') open?.() }}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', paddingLeft: 6, paddingRight: 6, borderRadius: 6, focusVisible: { outlineWidth: 2, outlineColor: ink }, backgroundColor: alpha(ink, hover && open ? 0.22 : 0.12), cursor: open ? 'pointer' : 'default' }}>
      <Word text={segment.token} color={ink} weight={500} />
    </div>
  }
  const color = hover && open ? t.link : accent
  return <>
    <div role={open ? 'link' : undefined} tabIndex={open ? 0 : undefined} onKeyDown={e => { if (open && (e.key === 'enter' || e.key === 'space')) { e.preventDefault(); open() } }} aria-label={segment.attachment ? `Preview ${segment.attachment.name}` : undefined} testId={`inline-token-${segment.kind}`} onClick={open} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', gap: 4, borderRadius: 5, focusVisible: { outlineWidth: 2, outlineColor: t.link }, cursor: open ? 'pointer' : 'default', flexShrink: 0 }}>
      <Icon source={tokenIcon(segment.kind, segment.token)} size={13.3} color={accent} />
      <Word text={first} color={color} weight={500} />
    </div>
    {rest && <Words text={rest} color={color} weight={500} />}
  </>
}

/**
 * A skill chip: the glyph and capped label every token carries, plus a tooltip and accessible name naming the skill
 * whole. It resolves through the thread's project skill index on the thread's machine (`useResolvedSkill`); only a
 * resolved skill is a link (click, Enter, Space) and opens its page, everything else is inert and the tooltip says why.
 */
function SkillToken({ segment, target, threadId }: { segment: Extract<Segment, { token: string }>; target: SkillChipTarget; threadId?: ThreadId }) {
  const t = useTheme()
  const pane = usePaneAccess()
  const [hover, setHover] = useState(false)
  const accent = t.v('--color-accent-blue')
  const { state, context } = useResolvedSkill(threadId, target)
  const openable = state.kind === 'found'
  const tip = skillChipTip(target.name, state)
  const open = () => { if (state.kind === 'found') openSkillPage(pane.id, state.skill, context?.machineId) }
  return <Tip label={tip} size={Math.min(260, 24 + [...segment.label].length * 7)}>
    <div role={openable ? 'link' : undefined} aria-label={tip} tabIndex={0} testId={`inline-token-${segment.kind}`}
      onClick={openable ? open : undefined}
      onKeyDown={openable ? (e: { key?: string; preventDefault?: () => void }) => {
        const pressed = e.key?.toLowerCase()
        if (pressed === 'enter' || pressed === 'space' || e.key === ' ') { e.preventDefault?.(); open() }
      } : undefined}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)} onBlur={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', gap: 4, borderRadius: 5, focusVisible: { outlineWidth: 2, outlineColor: t.link }, cursor: openable ? 'pointer' : 'default', flexShrink: 1, minWidth: 0 }}>
      <Icon source={tokenIcon(segment.kind, segment.token)} size={13.3} color={accent} />
      <Word text={segment.label} color={hover && openable ? t.link : accent} weight={500} truncate />
    </div>
  </Tip>
}

export const TokenText = memo(function TokenText({ segments, threadId, onOpenAttachment }: { segments: Segment[]; threadId?: ThreadId; onOpenAttachment?: (attachment: AttachmentPreview) => void }) {
  const t = useTheme()
  const body = useMemo(() => segments, [segments])
  return <div testId="token-text" style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}>
    {body.map((segment, i) => {
      if (!('text' in segment)) return <Token key={i} segment={segment} threadId={threadId} onOpenAttachment={onOpenAttachment} />
      const { url } = segment
      if (!url) return <Words key={i} text={segment.text} color={t.text} />
      return wordPieces(url).map((piece, j) => <div key={i + '.' + j} role="link" onClick={e => openReview(url, e)} style={{ cursor: 'pointer' }}>
        <Word text={piece} color={t.link} />
      </div>)
    })}
  </div>
})
