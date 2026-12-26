// A sent message turned back into a draft: the text with its chips, the
// references those chips stand for, and the attachments it carried. Prompt
// recall (↑ in an empty composer), queued-message editing and the stash all
// load a prompt through here, so a restored prompt resends as the same parts
// it was sent as — mention chips included, not just plain text.
import {
  createComposerMentionReference,
  createComposerPullReference,
  fencedCodeRanges,
  nextAttachmentLabel,
  pullReferenceIdentity,
  type ComposerMentionReference,
  type ComposerPullReference,
} from '../../../../packages/koko-client/src/composerTokens.ts'
import {
  formatThreadReference,
  threadReferenceLabel,
  type ComposerThreadReference,
} from '../../../../packages/koko-client/src/threadReferences.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ContentPart, SkillInfo } from '../../../../packages/koko-client/src/types.ts'
import { trailingAttachmentLabel } from './attached.ts'
import type { DraftReferences } from './Completion.tsx'

/** `DraftReferences` in a form storage can hold (the stash writes it out). */
export interface StoredReferences {
  mentioned: string[]
  picked: [string, SkillInfo][]
  threads: ComposerThreadReference[]
  mentions: ComposerMentionReference[]
  /** Absent in drafts stored before pull-request references existed. */
  pulls?: ComposerPullReference[]
}

export const emptyReferences = (): StoredReferences => ({ mentioned: [], picked: [], threads: [], mentions: [], pulls: [] })

export const storeReferences = (refs: DraftReferences): StoredReferences => ({
  mentioned: [...refs.mentioned],
  picked: [...refs.picked],
  threads: refs.threads,
  mentions: refs.mentions,
  pulls: refs.pulls,
})

export const draftReferences = (stored: StoredReferences): DraftReferences => ({
  mentioned: new Set(stored.mentioned),
  picked: new Map(stored.picked),
  threads: stored.threads,
  mentions: stored.mentions,
  pulls: stored.pulls ?? [],
})

/** An attachment a sent prompt carried: its upload on the thread's machine, and the label its `@token` uses. */
export interface AttachmentSeed {
  asset_id: string
  name: string
  media_type: string
  size: number
  label: string
  /**
   * The upload belongs to the thread this prompt came from, not to this
   * draft. Removing it, clearing the draft, or editing the queued message
   * drops only the draft reference and never deletes the file. Absent on a
   * fresh attachment the person added in this draft.
   */
  borrowed?: boolean
}

/** Image bytes a sent prompt carried inline (or in the media store): they upload again when the draft loads. */
export type ImageSeed = { label?: string } & (
  | { kind: 'image'; media_type: string; data: string }
  | { kind: 'media'; hash: string; mime: string; size: number }
)

export interface PromptDraft {
  text: string
  references: StoredReferences
  attachments: AttachmentSeed[]
  images: ImageSeed[]
}

/** A skill part as the picked entry the composer keeps: the token is `$name`, matched case-insensitively. */
const pickedSkill = (name: string, path: string): [string, SkillInfo] => [
  name.toLowerCase(),
  { name, path, scope: 'user', enabled: true },
]

/** `@image1` / `@file2` / `@pasted3` tokens the text carries outside fenced code, distinct, in first-appearance order. */
function attachmentTokens(text: string): string[] {
  const seen: string[] = []
  const fences = fencedCodeRanges(text)
  const pattern = /(^|[\s([{"'“‘])@((?:image|file|audio|pasted)\d+)(?=[\s,.;:!?)\]}"'”’]|$)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    const start = match.index + match[1]!.length
    const end = start + match[2]!.length + 1
    if (fences.some((range) => start < range.end && end > range.start)) continue
    if (!seen.includes(match[2]!)) seen.push(match[2]!)
  }
  return seen
}

/**
 * The draft a message's parts came from. Text and chip tokens rebuild the
 * prompt; attachments take the labels their tokens in the text name (the nth
 * `@imageN` token is the nth image part), and one the text never mentions
 * gets the next free label, as it did when it was attached. Parts Koko added
 * itself (system rows, forwarded thread messages, delegated results) are not
 * the user's prompt and stay out.
 */
export function partsToDraft(parts: readonly ContentPart[]): PromptDraft {
  const references = emptyReferences()
  const seeds: Omit<AttachmentSeed, 'label'>[] = []
  // A stored image may have been converted to inline bytes or a media part.
  // Its preceding token still owns the label even when images were reordered.
  const labels = new Map<string, string>()
  const imageLabels = new Set<string>()
  const images: ImageSeed[] = []
  let text = ''
  for (const [index, part] of parts.entries()) {
    const previous = parts[index - 1]
    const token = previous?.type === 'text' && ['attachment', 'image', 'media'].includes(part.type) ? trailingAttachmentLabel(previous.text) : undefined
    const imageLabel = token?.startsWith('image') && !imageLabels.has(token) ? token : undefined
    switch (part.type) {
      case 'text':
        text += part.text
        break
      case 'file_mention':
        text += `@${part.path}`
        if (!references.mentioned.includes(part.path)) references.mentioned.push(part.path)
        break
      case 'skill':
        text += `$${part.name}`
        if (!references.picked.some(([key]) => key === part.name.toLowerCase())) references.picked.push(pickedSkill(part.name, part.path))
        break
      case 'mention': {
        const reference = createComposerMentionReference(part, references.mentions)
        if (!references.mentions.some((r) => r.part.path === part.path)) references.mentions.push(reference)
        text += reference.token
        break
      }
      case 'thread_reference': {
        const previous = references.threads.find((r) => r.part.thread_id === part.thread_id)
        if (previous) {
          text += previous.token
          break
        }
        const used = new Set(references.threads.map((r) => r.token))
        let token = formatThreadReference(part)
        const label = threadReferenceLabel(part)
        let index = 2
        while (used.has(token)) token = formatThreadReference({ title: `${label} (${index++})` })
        references.threads.push({ token, part })
        text += token
        break
      }
      case 'pull_request_reference': {
        const reference = createComposerPullReference(part, references.pulls ?? [])
        if (!(references.pulls ?? []).some((r) => pullReferenceIdentity(r.part) === pullReferenceIdentity(part))) (references.pulls ??= []).push(reference)
        text += reference.token
        break
      }
      case 'attachment':
        if (token && !labels.has(part.asset_id) && ![...labels.values()].includes(token)) {
          const prefix = part.media_type.startsWith('image/') ? 'image' : part.media_type.startsWith('audio/') ? 'audio' : 'file'
          if (token.startsWith(prefix) || (prefix === 'file' && token.startsWith('pasted') && part.name.startsWith('pasted-text'))) labels.set(part.asset_id, token)
        }
        if (!seeds.some((s) => s.asset_id === part.asset_id)) seeds.push({ asset_id: part.asset_id, name: part.name, media_type: part.media_type, size: part.size, borrowed: true })
        break
      case 'image':
        if (imageLabel) imageLabels.add(imageLabel)
        images.push({ ...(imageLabel ? { label: imageLabel } : {}), kind: 'image', media_type: part.media_type, data: part.data })
        break
      case 'media':
        if (imageLabel) imageLabels.add(imageLabel)
        images.push({ ...(imageLabel ? { label: imageLabel } : {}), kind: 'media', hash: part.media.hash, mime: part.media.mime, size: part.media.size })
        break
      default:
        break
    }
  }
  const tokens = attachmentTokens(text)
  const taken = new Set([...imageLabels, ...labels.values()])
  const attachments: AttachmentSeed[] = seeds.map((seed) => {
    const kind = seed.media_type.startsWith('image/') ? 'image' : seed.media_type.startsWith('audio/') ? 'audio' : 'file'
    const prefixes = kind === 'file' && seed.name.startsWith('pasted-text') ? ['pasted', 'file'] : [kind]
    const token = labels.get(seed.asset_id) ?? tokens.find((t) => prefixes.some((prefix) => t.startsWith(prefix)) && !taken.has(t))
    const label = token ?? nextAttachmentLabel(seed.media_type, taken)
    taken.add(label)
    return { ...seed, label }
  })
  return { text, references, attachments, images }
}

/** Whether a draft holds anything worth recalling or stashing. */
export const draftHasContent = (draft: PromptDraft): boolean =>
  draft.text.trim().length > 0 || draft.attachments.length > 0 || draft.images.length > 0

export interface HistoryPrompt {
  id: string
  draft: PromptDraft
}

/**
 * The thread's sent prompts, oldest first: its user blocks, then any send
 * still in flight that the transcript has not caught up with. A prompt that
 * rebuilds to nothing (a system row alone) is not history, and neither is an
 * attachment-only prompt: recall walks text, so a bare file has nothing to
 * walk to. Consecutive duplicates list once, as a shell history does; the
 * same prompt sent again after another one lists again.
 */
export function recallHistory(blocks: readonly Block[], pending: readonly { id: string; parts: readonly ContentPart[] }[] = []): HistoryPrompt[] {
  const history: HistoryPrompt[] = []
  const seen = new Set<string>()
  const add = (id: string, parts: readonly ContentPart[]) => {
    if (seen.has(id)) return
    seen.add(id)
    const draft = partsToDraft(parts)
    if (!draft.text.trim()) return
    const previous = history.at(-1)
    if (previous && JSON.stringify(previous.draft) === JSON.stringify(draft)) return
    history.push({ id, draft })
  }
  for (const block of blocks) if (block.kind === 'user') add(block.id, block.message.parts)
  for (const send of pending) add(send.id, send.parts)
  return history
}

/**
 * ↑/↓ through the history, shell-style: ↑ from an empty composer recalls the
 * newest prompt, ↑ again walks older, ↓ walks back and past the newest
 * restores what the composer held when browsing started. Editing a recalled
 * prompt ends the walk: it is a normal draft from there.
 */
export interface RecallState {
  /** Index into the history being shown, or null when not browsing. */
  index: number | null
  /** The draft browsing started from, restored past the newest prompt. */
  saved: PromptDraft | null
  /** The text currently shown from history; an edit that changes it ends the walk. */
  shownText: string | null
  /** The history entry being shown, so a list that shrinks or shifts mid-browse can be followed. */
  shownId?: string | null
}

export const idleRecall = (): RecallState => ({ index: null, saved: null, shownText: null, shownId: null })

export type RecallStep =
  | { kind: 'show'; state: RecallState; draft: PromptDraft }
  | { kind: 'restore'; state: RecallState; draft: PromptDraft }
  /** Browsing, and the key is consumed without moving: ↑ on the oldest entry must not move the caret. */
  | { kind: 'stay'; state: RecallState }
  | { kind: 'none'; state: RecallState }

const emptyDraft = (): PromptDraft => ({ text: '', references: emptyReferences(), attachments: [], images: [] })

const showAt = (state: RecallState, history: readonly HistoryPrompt[], index: number): RecallStep => {
  const entry = history[index]!
  return { kind: 'show', state: { ...state, index, shownText: entry.draft.text, shownId: entry.id }, draft: entry.draft }
}

/**
 * Where the walk stands in this list. The shown entry is followed by id when
 * the list moved under it; when the entry is gone and the list shrank past
 * the walk, the walk clamps to the oldest entry instead of jumping to the
 * newest or falling out of the browse. Null when not browsing, or when
 * nothing is left to browse.
 */
function recallIndex(state: RecallState, history: readonly HistoryPrompt[]): number | null {
  if (state.index === null || !history.length) return null
  if (state.shownId) {
    const at = history.findIndex((entry) => entry.id === state.shownId)
    if (at >= 0) return at
    if (state.index >= history.length) return 0
  }
  return Math.min(state.index, history.length - 1)
}

export function recallUp(state: RecallState, history: readonly HistoryPrompt[], current: PromptDraft): RecallStep {
  if (state.index === null) {
    if (!history.length) return { kind: 'none', state }
    // Browsing starts only from a composer with no text: ↑ in a draft moves
    // the caret. Attachments alone do not block it; they stay attached while
    // browsing and come back exactly with the saved draft (`Composer.tsx`).
    if (current.text.trim()) return { kind: 'none', state }
    return showAt({ ...state, saved: current }, history, history.length - 1)
  }
  if (!history.length) return { kind: 'restore', state: idleRecall(), draft: state.saved ?? emptyDraft() }
  const index = recallIndex(state, history)!
  // A shrunk list clamped the walk to the oldest entry: show that entry.
  if (index !== state.index || history[index]!.id !== state.shownId) return showAt(state, history, index)
  if (index === 0) return { kind: 'stay', state }
  return showAt(state, history, index - 1)
}

export function recallDown(state: RecallState, history: readonly HistoryPrompt[]): RecallStep {
  if (state.index === null) return { kind: 'none', state }
  if (!history.length) return { kind: 'restore', state: idleRecall(), draft: state.saved ?? emptyDraft() }
  const index = recallIndex(state, history)!
  if (index !== state.index || history[index]!.id !== state.shownId) return showAt(state, history, index)
  if (index >= history.length - 1) {
    return { kind: 'restore', state: idleRecall(), draft: state.saved ?? emptyDraft() }
  }
  return showAt(state, history, index + 1)
}

/** The composer text changed: still the recalled prompt, or an edit that makes it a normal draft. */
export function recallEdited(state: RecallState, text: string): RecallState {
  return state.index !== null && text !== state.shownText ? idleRecall() : state
}
