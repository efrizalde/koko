import { useNotes, refreshNotes } from '../notes/store.ts'
import { useTasks, refreshTasks } from '../tasks/store.ts'
// The composer's @ mention, / command and $ skill completions
// (`views/Composer.tsx:436-682`, list styles `COMPOSER_COMMAND_MENU_*`): one
// opaque list floating 8px above the card at its full width, rows at 36px
// with a 16px icon, the title in full ink and the description muted on one
// line, section labels between kinds. ↑/↓ move, Enter or Tab pick, Escape
// dismisses that trigger. An item already in the draft stays in the list with a check, a tinted row and an "Attached" hint, and
// picking it again removes it (`attached.ts`; the draft's own tokens are the source of truth). Native key interception handles key-down and repeat;
// ⌃N/⌃P remain additional shortcuts.
//
// Completion uses the native UTF-16 selection and one undoable edit.
import { inlineTokenLabel, mentionTokenKind } from '@/lib/inlineTokenLabel'
import { pullPickerLabels, pullPickerRow } from '../../../../packages/koko-client/src/pullRequests.ts'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  fuzzyScore,
  hashAtCaret,
  rankMentionModels,
  rankMentionProjects,
  rankPullRequests,
  rowScore,
  MENTION_ALL_PER_KIND,
  MENTION_FILTER_LABEL,
  MENTION_KIND_LIMIT,
  MENTION_KINDS,
  mentionArrowsSwitchChips,
  mentionAtCaret,
  advanceMentionContinuation,
  parseMentionQuery,
  rankMentionNotes,
  rankMentionTasks,
  type MentionContinuation,
  type MentionFilter,
  type MentionKind,
  type MentionModel,
} from '../shared/views/composerMentions.ts'
import { noteScopeLabel, noteTitle } from '@/state/notesModel'
import { keyMatchesQuery, PRIORITY_LABEL, STATUS_LABEL } from '@/state/tasksModel'
import { BROWSER_MENTION_PATH, COMPUTER_MENTION_PATH, folderMentionPart, modelMentionPart, noteMentionPart, palMentionPart, parseKokoMention, projectMentionPart, taskMentionPart, type ModelReference } from '../../../../packages/koko-client/src/userInput.ts'
import { palForThread, rankMentionPals, supportsThreadPalMentions } from '../../../../packages/koko-client/src/pals.ts'
import { PalAvatar } from '../pals/PalAvatar.tsx'
import { recordPalMention, useMachinePals, useRecentMentionPalIds } from '../pals/store.ts'
import { sharesHome } from '../notes/home.ts'
import { isMacKeys } from '../platform/keys.ts'
import { MentionChips } from './MentionChips.tsx'
import { completionSpoken } from './completionSpoken.ts'
import { tokenIcon } from './token-icons.ts'
import { struckLabel, tokenText, type TokenReference } from './token-text.ts'
import { getAttachmentIconName, getFileIconName } from '../shared/lib/kit/fileIcons.ts'
import { menuFileIcons } from '../native/diff-file-icons.ts'
import { fileIconColors } from '../native/file-icon-colors.ts'
import { PriorityGlyph, StatusGlyph } from '../tasks/Glyphs.tsx'
import { FONT_MONO } from '../theme.ts'
import {
  buildStructuredTextParts,
  chipInsertionEdit,
  COMPOSER_TRIGGER_AFTER,
  createComposerMentionReference,
  fencedCodeRanges,
  skillTriggerAt,
  createComposerPullReference,
  pullReferenceIdentity,
  pullReferencePart,
  type ComposerMentionReference,
  type ComposerPullReference,
  convertTypedSlashSkills,
  type AttachmentReference,
} from '../../../../packages/koko-client/src/composerTokens.ts'
import { createComposerThreadReference, threadAgeLabel, threadAgentLabel, threadReferenceLabel, type ComposerThreadReference, type PastedThreadLink } from '../../../../packages/koko-client/src/threadReferences.ts'
import { isChildThread } from '../../../../packages/koko-client/src/subagents.ts'
import { skillSourceLabel, uniqueSkills } from '../../../../packages/koko-client/src/skillSources.ts'
import { agentCommandSkills } from '../../../../packages/koko-client/src/nativeCommands.ts'
import { skillsElsewhere, viewMachine, type ElsewhereSkill } from '../../../../packages/koko-client/src/skillSync.ts'
import { FREE_CHAT_PROJECT_ID, isFreeChatProject, providerDisplayName, type ContentPart, type MachineId, type NoteId, type NoteSummary, type Pal, type Project, type ProjectId, type ProviderKind, type ProviderStatus, type PullRequest, type SkillInfo, type TaskItem, type Thread } from '../../../../packages/koko-client/src/types.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { getSkillsView, subscribeSkills, watchSkills } from '../skills/store.ts'
import { problemLine } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { SKILL_TEXT_MAX_BYTES, skillTextInsertion } from './skillText.ts'
import { copyKey, copySkillHere, isCopying, useCopies } from './copyHere.ts'
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { attachmentQuery, inPromptOrder, removalEdit, standingTokens, type Range } from './attached.ts'
import { getState, localClient, machineOfProjectId, ownProjectId, projectClientOrNull, threadClientOrNull, useApp } from '../state.ts'
import { useMachineLive } from '../machines/away.ts'
import { Working } from '../kit/Working.tsx'
import { Label, useTheme } from '../ui.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { EDGE_FADE } from '../native/local-build.ts'
import { G } from './glyphs.ts'
import { T } from '../transcript/glyphs.ts'
import { AttachedGroup, type AttachedRow } from './AttachedGroup.tsx'
import { muted, PICKER_RADIUS, PopupLayer, PopupPresence, type PopupExit, popoverStyle, SectionLabel } from './Menu.tsx'

/** Closing punctuation or a closing bracket: a completed chip sits against it with no space between. */
const CLOSING_AFTER_CARET = new RegExp(`[${COMPOSER_TRIGGER_AFTER}]`)

export interface SlashCommand {
  name: string
  label?: string
  hint: string
  icon: string
  run: () => void
  /** Checked before the typed token leaves the draft; false refuses the
   *  command (it has already shown why) and keeps the draft exactly as typed. */
  canRun?: () => boolean
  /** A harness command: typed into the prompt as `/invocation` rather than run here. */
  insert?: boolean
  invocation?: string
}

/** How the picker shows an attachment: a display name ("Pasted image 1") and a thumbnail source for images. */
export interface AttachmentView { title: string; preview: string | null }

type Item =
  | { id: string; type: 'pal'; pal: Pal; duplicateName: boolean }
  | { id: string; type: 'note'; note: NoteSummary; snippet: string | null }
  | { id: string; type: 'task'; task: TaskItem }
  | { id: string; type: 'thread'; thread: Thread; snippet?: string | null }
  | { id: string; type: 'file'; path: string }
  /** A folder mention; in the directory picker (`browse`) Enter opens or goes up instead of attaching, except `use`, which attaches the folder being browsed. */
  | { id: string; type: 'folder'; path: string; browse?: 'use' | 'open' | 'parent'; label?: string }
  | { id: string; type: 'project'; project: Project }
  | { id: string; type: 'model'; model: MentionModel; ambiguous: boolean }
  | { id: string; type: 'pull'; pr: PullRequest; linked: boolean; labels: ReturnType<typeof pullPickerRow> }
  | { id: string; type: 'attachment'; label: string; name: string; mediaType: string; title: string; preview: string | null }
  | { id: string; type: 'command'; command: SlashCommand }
  | { id: string; type: 'skill'; skill: SkillInfo }
  | { id: string; type: 'plugin'; skill: SkillInfo }
  /** A skill only another online machine has (#368): dimmed, and picking it copies it here first. */
  | { id: string; type: 'elsewhere'; skill: ElsewhereSkill; copying: boolean }

// The chip each picked token renders as. A pick passes its chip to the edit that inserts it, and `tokens` lists the same
// chips for later renders, so both read from these.
const mentionReference = (r: { token: string; part: { path: string } }, struck = false): TokenReference => { const kind = mentionTokenKind(r.part.path); const label = inlineTokenLabel(kind, r.token); return { token: r.token, label: struck ? struckLabel(label) : label, icon: tokenIcon(kind, r.token) } }
const threadReference = (r: { token: string }): TokenReference => ({ token: r.token, label: inlineTokenLabel('thread', r.token), icon: tokenIcon('thread', r.token) })
const pullReference = (r: ComposerPullReference): TokenReference => ({ token: r.token, label: r.token, icon: tokenIcon('pull', r.token) })
const fileReference = (path: string): TokenReference => ({ token: `@${path}`, label: path, icon: tokenIcon('file', `@${path}`) })
export const skillReference = (skill: Pick<SkillInfo, 'name' | 'display_name' | 'path' | 'scope'>): TokenReference => skill.scope === 'plugin'
  ? { token: `@${skill.display_name ?? skill.name}`, label: skill.display_name ?? skill.name, icon: tokenIcon(skill.path === COMPUTER_MENTION_PATH ? 'computer' : skill.path === BROWSER_MENTION_PATH ? 'browser' : 'plugin', '') }
  : { token: `$${skill.name}`, label: skill.name, icon: tokenIcon('skill', '') }

/** `origin`: the agent's own skills, or the ones listed from other agents' folders (`home` set). Best first, with each score. */
function scoreSkills(skills: readonly SkillInfo[], query: string, limit = 12, scope: 'skill' | 'plugin' = 'skill', origin: 'own' | 'other' = 'own'): { skill: SkillInfo; score: number }[] {
  return skills
    .filter((skill) => skill.enabled && (skill.scope === 'plugin') === (scope === 'plugin') && !!skill.home === (origin === 'other'))
    .flatMap((skill) => {
      const score = rowScore([skill.name, skill.display_name ?? ''], [skill.description ?? ''], query)
      return score == null ? [] : [{ skill, score }]
    })
    .sort((a, b) => a.score - b.score || a.skill.name.localeCompare(b.skill.name))
    .slice(0, limit)
}
const rankSkills = (...args: Parameters<typeof scoreSkills>): SkillInfo[] => scoreSkills(...args).map(({ skill }) => skill)

/** At most this many "On <machine>" rows, and only once something is typed. */
const ELSEWHERE_LIMIT = 5

function titleCase(s: string): string {
  return s
    .replace(/[-_]+/g, ' ')
    .replace(/\s*:\s*/g, ': ')
    .replace(/(^|[\s:])(\w)/g, (_m, sep: string, c: string) => `${sep}${c.toUpperCase()}`)
}

const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const parentPath = (p: string) => (p.lastIndexOf('/') === -1 ? '' : p.slice(0, p.lastIndexOf('/')))

// Native text buffers remount across navigation. Keep the associated wire parts
// with the draft, bounded independently of transcript history.
/** The chips a draft's text carries (mentioned files, picked skills, thread, item and pull-request references). */
export type DraftReferences = { mentioned: Set<string>; picked: Map<string, SkillInfo>; threads: ComposerThreadReference[]; mentions: ComposerMentionReference[]; pulls: ComposerPullReference[] }
const referenceDrafts = new Map<string, DraftReferences>()

export function useCompletion({
  draftKey,
  text,
  setText,
  caret = text.length,
  composing = false,
  edit,
  projectId,
  machine,
  provider,
  providers,
  currentThreadId,
  attachments,
  attachmentViews,
  commands,
  canMentionPals,
}: {
  draftKey: string
  text: string
  setText: (text: string) => void
  caret?: number
  composing?: boolean
  /** `added`: the chip the replacement introduces (see `TokenTextareaHandle.edit`). */
  edit?: (start: number, end: number, replacement: string, added?: readonly TokenReference[]) => boolean
  projectId?: ProjectId
  /**
   * A new chat's machine (the composer's machine chip) and that machine's own id for the project. Without a thread the lists
   * come from it; a thread's lists always come from the thread's machine.
   */
  machine?: { id: MachineId; projectId?: ProjectId }
  provider?: { kind: ProviderKind; instance: string }
  /** Every provider the composer's machine offers, for `@` model mentions. */
  providers?: readonly ProviderStatus[]
  currentThreadId?: string
  attachments: AttachmentReference[]
  /** How the picker shows an attachment, by its label (`image1`): a display name and a thumbnail source. */
  attachmentViews?: ReadonlyMap<string, AttachmentView>
  commands: SlashCommand[]
  /** Optional override for whether Pal mentions are enabled (defaults to capability + regular-thread check). */
  canMentionPals?: boolean
}) {
  const [mentionRefs, setMentionRefs] = useState<ComposerMentionReference[]>(() => referenceDrafts.get(draftKey)?.mentions ?? [])
  const [mentioned, setMentioned] = useState<Set<string>>(() => referenceDrafts.get(draftKey)?.mentioned ?? new Set())
  const [picked, setPicked] = useState<Map<string, SkillInfo>>(() => referenceDrafts.get(draftKey)?.picked ?? new Map())
  const [threadRefs, setThreadRefs] = useState<ComposerThreadReference[]>(() => referenceDrafts.get(draftKey)?.threads ?? [])
  const [pullRefs, setPullRefs] = useState<ComposerPullReference[]>(() => referenceDrafts.get(draftKey)?.pulls ?? [])
  const pickedAtTokens = useMemo<readonly TokenReference[]>(() => {
    const list: TokenReference[] = []
    for (const r of mentionRefs) if (r.token.startsWith('@')) list.push({ token: r.token, label: r.token })
    for (const r of threadRefs) if (r.token.startsWith('@')) list.push({ token: r.token, label: r.token })
    for (const path of mentioned) list.push({ token: `@${path}`, label: `@${path}` })
    for (const item of picked.values()) {
      if (item.scope === 'plugin') {
        const token = skillReference(item).token
        if (token.startsWith('@')) list.push({ token, label: token })
      }
    }
    return list
  }, [mentionRefs, threadRefs, mentioned, picked])
  // The `@` whose picker is open, so typing spaces in a multi-word name keeps
  // it open. Cleared the moment the caret leaves that query, a pick lands, or
  // Escape dismisses it, so an old `@` or completed chip never reopens.
  const [mentionContinuation, setMentionContinuation] = useState<MentionContinuation | null>(null)
  const activeContinuation = useMemo(
    () => advanceMentionContinuation(mentionContinuation, text, caret),
    [mentionContinuation, text, caret],
  )
  const mention = useMemo(() => {
    const match = mentionAtCaret(text, caret, activeContinuation?.start ?? null)
    if (!match) return null
    if (
      pickedAtTokens.length > 0 &&
      tokenText(text, pickedAtTokens).spans.some(
        (span) => span.sourceStart === match.start && span.sourceEnd <= caret,
      )
    ) return null
    return match
  }, [text, caret, activeContinuation, pickedAtTokens])
  const ownThread = useApp((s) => (currentThreadId ? s.threads.find((t) => t.id === currentThreadId) : undefined))
  const threads = useApp((s) => (mention ? s.threads : EMPTY_THREADS))
  const projects = useApp((s) => (mention ? s.projects : EMPTY_PROJECTS))
  const hasText = text.length > 0
  useEffect(() => {
    referenceDrafts.delete(draftKey)
    if (!hasText) return
    referenceDrafts.set(draftKey, { mentioned, picked, threads: threadRefs, mentions: mentionRefs, pulls: pullRefs })
    if (referenceDrafts.size > 100) referenceDrafts.delete(referenceDrafts.keys().next().value!)
  }, [draftKey, hasText, mentioned, picked, threadRefs, mentionRefs, pullRefs])
  const [dismissed, setDismissed] = useState<string | null>(null)
  // Keyboard dismissal (Escape, Enter, Tab pick) unmounts at once; a click pick plays the exit.
  const [instantClose, setInstantClose] = useState(false)
  const [sel, setSel] = useState<{ sig: string; index: number }>({ sig: '', index: 0 })
  const [files, setFiles] = useState<{ query: string; files: string[]; folders: string[] }>({ query: '', files: [], folders: [] })
  // This panel's mention searches supersede each other on the daemon: a new
  // query cancels the previous in-flight search for this panel only.
  const searchPanel = useRef(crypto.randomUUID())
  const [found, setFound] = useState<{ query: string; threads: { thread: Thread; snippet?: string | null }[] }>({ query: '', threads: [] })
  const [catalog, setCatalog] = useState<{ key: string; skills: SkillInfo[] }>({ key: '', skills: [] })
  // Bumped when a "Copy here" lands: the catalog is read again (its cache on the target was cleared).
  const [catalogEpoch, setCatalogEpoch] = useState(0)
  /** A copied skill to insert once the catalog lists it, if the same `/` or `$` is still being typed. */
  const insertAfterCopy = useRef<{ name: string; menuKey: string } | null>(null)
  /** The skill whose instructions are being read to insert as text (#857): its row says so, and Send waits for it. */
  const [skillText, setSkillText] = useState<string | null>(null)
  const textNow = useRef(text)
  textNow.current = text

  // Where the lists come from: the thread's machine, else the machine the new chat runs on, and that machine's project id.
  const listMachine = currentThreadId ? ownThread?.machineId : machine?.id
  const listProject = currentThreadId ? (ownThread && projectId ? ownProjectId(ownThread) : projectId) : machine?.projectId ?? projectId
  // A free chat has no project, but its machine still lists the agent's user and plugin skills under the free-chat id.
  const skillsProject = listProject ?? FREE_CHAT_PROJECT_ID
  // `null` while that machine is away: the menus list what is local and read again once it is back (`listLive`).
  const listClient = () => {
    if (currentThreadId) {
      const own = getState().threads.find((t) => t.id === currentThreadId)
      return threadClientOrNull(currentThreadId, own?.machineId)
    }
    return projectClientOrNull(machine?.projectId ?? projectId, machine?.id)
  }
  const listLive = useMachineLive(listMachine)
  // Subscribe to connection status so reconnects/disconnects recompute `hasClient`
  // without gating tests that mock `projectClient`/`threadClient` directly.
  useApp((s) => s.status)
  const hasClient = listLive && !!listClient()

  // The chip picked for one `@` (keyed by its position); a new `@` starts on All.
  const [chip, setChip] = useState<{ key: string; filter: MentionFilter }>({ key: '', filter: 'all' })
  const [noteHits, setNoteHits] = useState<{ query: string; hits: ReadonlyMap<NoteId, string> }>({ query: '', hits: NO_HITS })
  // `@note:login` searches notes for "login"; `term` is what every search uses.
  const scope = useMemo(() => (mention ? parseMentionQuery(mention.query) : null), [mention])
  const term = scope ? scope.term : null
  const mentionKey = mention ? `@${mention.start}` : null
  const attachmentsOnly = attachmentQuery(mention?.query ?? null)
  const filter: MentionFilter = attachmentsOnly ? 'all' : scope?.kind ?? (chip.key === mentionKey ? chip.filter : 'all')
  const wants = (kind: MentionKind) => !!mention && !attachmentsOnly && (filter === 'all' || filter === kind)
  const wantsNotes = wants('note')
  const wantsTasks = wants('task')
  const wantsPlugins = wants('plugin')
  // The directory picker behind the Folders chip: the folder being browsed, rooted at the project (or the thread's
  // worktree). A new `@` starts back at the root; drilling never attaches, only the picker's Use row does.
  const [browse, setBrowse] = useState<{ key: string; dir: string }>({ key: '', dir: '' })
  const browseDir = browse.key === mentionKey ? browse.dir : ''
  const [folderList, setFolderList] = useState<{ key: string; dirs: string[] }>({ key: '', dirs: [] })
  // Notes and tasks are read only while the @ picker is up, so their changes never re-render an idle composer.
  // A draft already carrying a note chip is the exception: its pill must strike
  // through if that note is deleted before sending, so the feed stays live then.
  const hasNoteMention = mentionRefs.some(r => parseKokoMention(r.part.path)?.kind === 'note')
  const noteFeed = useNotes(s => (mention || hasNoteMention ? s.notes : NO_NOTES))
  const deletedNoteIds = useMemo(() => new Set((noteFeed ?? []).filter(note => note.deleted_at).map(note => note.id)), [noteFeed])
  const taskFeed = useTasks(s => (mention ? s.tasks : NO_TASKS))
  const slash = useMemo(() => {
    const start = text.lastIndexOf('/', caret - 1)
    if (start < 0 || (start > 0 && !/\s/.test(text[start - 1]!))) return null
    const token = text.slice(start + 1, caret)
    if (/\s/.test(token)) return null
    const skillOnly = token.toLowerCase().startsWith('skill:')
    return { start, query: skillOnly ? token.slice(6) : token, skillOnly }
  }, [text, caret])
  const skill = useMemo(() => (provider ? skillTriggerAt(text, caret) : null), [text, caret, provider])
  // `#` browses the current repository's pull requests; it needs a project to list from.
  const hash = useMemo(() => (projectId ? hashAtCaret(text, caret) : null), [text, caret, projectId])
  const [pullList, setPullList] = useState<{ key: string; pulls: PullRequest[]; error: string | null }>({ key: '', pulls: [], error: null })
  const pullKey = `${listMachine ?? ''}:${listProject ?? ''}`
  const hashOpen = !!hash
  const pullProject = useApp(s => hashOpen ? s.projects.find(project => project.id === listProject) : undefined)
  const pullLabels = pullPickerLabels(pullProject)
  const pullNoun = pullLabels.title.toLowerCase()
  useEffect(() => {
    if (!hashOpen || !listProject) return
    let live = true
    const client = listClient()
    if (!client) return
    void client
      .call('github.pr.list', { project_id: listProject, state: 'all', limit: 30 })
      .then((r) => live && setPullList({ key: pullKey, pulls: r.pull_requests, error: null }))
      .catch((error) => live && setPullList({ key: pullKey, pulls: [], error: problemLine(error, { action: `load ${pullNoun}` }) }))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hashOpen, pullKey, listLive, hasClient])
  // Pull requests this thread created or pushed to lead the `#` list, as do ones on its branch.
  const selectLinkedPulls = useMemo(() => {
    let seenBlocks: readonly Block[] | undefined
    let seenKey = ''
    let seenSet: Set<string> = EMPTY_IDS
    return (s: { open: { thread?: { id: string } | null; blocks: Block[] } }) => {
      if (!hashOpen || !currentThreadId || s.open.thread?.id !== currentThreadId) return EMPTY_IDS
      const blocks = s.open.blocks
      if (blocks === seenBlocks) return seenSet
      seenBlocks = blocks
      const next = new Set<string>()
      for (const block of blocks) if (block.kind === 'pull_request') next.add(`${block.link.owner}/${block.link.repo}#${block.link.number}`)
      const key = next.size === 0 ? '' : [...next].join('\0')
      if (key === seenKey) return seenSet
      seenKey = key
      seenSet = next
      return next
    }
  }, [hashOpen, currentThreadId])
  const linkedPulls = useApp(selectLinkedPulls)
  const pullHits = useMemo<Item[]>(() => {
    if (!hash) return []
    const pulls = pullList.key === pullKey ? pullList.pulls : []
    const branch = ownThread?.worktree?.branch
    const linked = new Set(linkedPulls)
    if (branch) for (const pr of pulls) if (pr.head === branch) linked.add(pullReferenceIdentity(pullReferencePart(pr)))
    return rankPullRequests(pulls, hash.query, linked).map((pr) => {
      const key = pullReferenceIdentity(pullReferencePart(pr))
      return { id: `pull:${key}`, type: 'pull' as const, pr, linked: linked.has(key), labels: pullPickerRow(pr) }
    })
  }, [hash, pullList, pullKey, linkedPulls, ownThread])
  // Projects on the thread's machine other than its own: a reference names the folder, never moves the workspace.
  const mentionProjects = useMemo(() => {
    if (term === null) return { any: false, hits: [] as Project[] }
    const own = listProject ?? projectId
    const list = projects.filter((project) => !isFreeChatProject(project.id) && project.id !== own && machineOfProjectId(project.id, listMachine) === listMachine)
    return { any: list.length > 0, hits: rankMentionProjects(list, term) }
  }, [projects, term, listProject, projectId, listMachine])
  // Every model the machine's providers offer, for delegation references.
  const mentionsOpen = !!mention
  const modelCatalog = useMemo(() => {
    if (!mentionsOpen) return []
    const models: MentionModel[] = []
    for (const status of providers ?? []) {
      if (!status.available) continue
      const instance = status.instances[0] ?? 'default'
      for (const model of status.models ?? []) {
        models.push({
          kind: status.kind,
          instance,
          model: model.id,
          displayName: model.display_name || model.id,
          providerLabel: model.provider ? `${status.display_name} · ${model.provider}` : status.display_name,
          ...(model.description ? { description: model.description } : {}),
          ...(model.is_default ? { isDefault: true } : {}),
        })
      }
    }
    return models
  }, [providers, mentionsOpen])
  const mentionModels = useMemo(() => ({
    any: modelCatalog.length > 0,
    hits: term !== null && (filter === 'all' || filter === 'model') ? rankMentionModels(modelCatalog, term, provider?.kind) : [],
  }), [modelCatalog, term, filter, provider?.kind])

  // Search independent sources together. A scoped picker never needs to fan out to the other sources.
  const searchFiles = wants('file') && !!projectId
  const searchThreads = wants('thread') && !!term
  const searchNotes = wantsNotes && !!term
  useEffect(() => {
    if (term === null || !(searchFiles || searchThreads || searchNotes)) return
    let live = true
    const id = setTimeout(() => {
      const client = listClient(), ownProject = listProject
      if (!client) return
      if (searchFiles && projectId)
        void client
          // A thread searches its own workspace (its worktree), as the file explorer lists it.
          .call('files.search', { project_id: ownProject ?? projectId, query: term, limit: 12, panel: searchPanel.current, ...(currentThreadId ? { thread_id: currentThreadId } : {}) })
          .then((r) => live && setFiles({ query: term, files: r.files ?? [], folders: r.folders ?? [] }))
          .catch(() => live && setFiles({ query: term, files: [], folders: [] }))
      if (searchThreads) void client
        .call('threads.search', { project_id: ownProject ?? null, all_projects: true, query: term, limit: 12 })
        .then((r) => live && setFound({ query: term, threads: r.threads ?? [] }))
        .catch(() => live && setFound({ query: term, threads: [] }))
      // Titles and previews match locally at once; the daemon adds body matches.
      if (searchNotes) void client
        .call('notes.search', { query: term, limit: 8 })
        .then((r) => live && setNoteHits({ query: term, hits: new Map((r.results ?? []).map((hit) => [hit.id, hit.snippet])) }))
        .catch(() => live && setNoteHits({ query: term, hits: NO_HITS }))
    }, term ? 30 : 0)
    return () => {
      live = false
      clearTimeout(id)
    }
  }, [term, projectId, currentThreadId, listMachine, listProject, listLive, hasClient, searchFiles, searchThreads, searchNotes])

  // The directory picker lists one folder at a time from the thread's machine, so empty folders are reachable too.
  const folderListKey = `${listMachine ?? ''}:${listProject ?? projectId ?? ''}:${currentThreadId ?? ''}:${browseDir}`
  const browsing = !!mention && filter === 'folder' && !!projectId
  useEffect(() => {
    if (!browsing || !projectId) return
    let live = true
    const client = listClient()
    if (!client) return
    void client
      .call('files.list', { project_id: listProject ?? projectId, path: browseDir, ...(currentThreadId ? { thread_id: currentThreadId } : {}) })
      .then((r) => live && setFolderList({ key: folderListKey, dirs: r.entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.path) }))
      .catch(() => live && setFolderList({ key: folderListKey, dirs: [] }))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browsing, folderListKey, listLive, hasClient])

  // Only @ needs connected apps. A slow app request must never hold up $ or / for the same account.
  const skillsOnly = !mention
  const catalogKey = provider ? JSON.stringify([listMachine, skillsProject, provider.kind, provider.instance, skillsOnly]) : ''
  const needsSkills = !!skill || !!slash || wantsPlugins
  useEffect(() => { if ((wantsNotes || hasNoteMention) && localClient()) void refreshNotes() }, [wantsNotes, hasNoteMention])
  useEffect(() => { if (wantsTasks && localClient()) void refreshTasks() }, [wantsTasks])
  useEffect(() => {
    if (!needsSkills || !provider) return
    let live = true
    void listClient()
      ?.call('skills.list', { project_id: skillsProject, provider: provider.kind, instance: provider.instance, include_other_agents: skillsOnly, skills_only: skillsOnly })
      .then((r) => live && setCatalog({ key: catalogKey, skills: uniqueSkills(r.skills) }))
      .catch(() => live && setCatalog({ key: catalogKey, skills: [] }))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsSkills, catalogKey, catalogEpoch, listLive, hasClient])
  // An ACP agent's own `$` commands join its skills (the open thread's `available_commands_update`).
  const threadCommands = useApp((s) => (currentThreadId && s.open.thread?.id === currentThreadId ? s.open.providerCommands : undefined))
  const agentSkills = useMemo(() => agentCommandSkills(threadCommands ?? [], provider?.kind), [threadCommands, provider?.kind])
  const listedSkills = catalog.key === catalogKey ? catalog.skills : null
  const skills = useMemo(() => [...agentSkills, ...(listedSkills ?? [])], [agentSkills, listedSkills])

  // Skills only the user's other online machines have (#368), read once per app session when a `/` or `$` list first opens.
  const elsewhereOpen = (!!skill || !!slash) && !!provider
  useEffect(() => { if (elsewhereOpen) watchSkills() }, [elsewhereOpen])
  const subscribeNetwork = useCallback((fn: () => void) => (elsewhereOpen ? subscribeSkills(fn) : () => {}), [elsewhereOpen])
  const network = useSyncExternalStore(subscribeNetwork, () => (elsewhereOpen ? getSkillsView() : null))
  const copies = useCopies(elsewhereOpen)
  // The machine the chat runs on, as the view names it (unset: the machine the user is at).
  const here = network ? viewMachine(network, listMachine) : null
  const elsewhere = useMemo(() => {
    const query = skill?.query ?? slash?.query ?? ''
    if (!network || !here || !query.trim() || catalog.key !== catalogKey) return []
    const known = new Set(skills.map((item) => item.name.toLowerCase()))
    return skillsElsewhere(network, here.id, known)
      .flatMap((item) => { const score = rowScore([item.entry.name, item.entry.display_name ?? ''], [], query); return score == null ? [] : [{ item, score }] })
      .sort((a, b) => a.score - b.score || a.item.entry.name.localeCompare(b.item.entry.name))
      .slice(0, ELSEWHERE_LIMIT)
      .map(({ item }): Item => ({ id: `elsewhere:${item.source.id}:${item.entry.name}`, type: 'elsewhere', skill: item, copying: isCopying(copyKey(here.id, item.entry.name)) }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [network, here, skill?.query, slash?.query, skills, catalog.key, catalogKey, copies])

  const threadHits = useMemo(
    () =>
      term === ''
        ? threads
            .filter((th) => th.id !== currentThreadId && th.status !== 'archived' && !isChildThread(th))
            .sort((a, b) => Number(b.project_id === projectId) - Number(a.project_id === projectId) || Date.parse(b.updated_at) - Date.parse(a.updated_at))
            .slice(0, 12)
            .map((thread) => ({ thread }))
        : found.query === term
          ? found.threads.filter((hit) => hit.thread.id !== currentThreadId)
          : [],
    [term, threads, found, currentThreadId, projectId],
  )

  const mentionNotes = useMemo(() => {
    if (term === null) return { any: false, hits: [] as { note: NoteSummary; snippet: string | null }[] }
    // Shared Global notes live on This Mac; this environment's daemon cannot read them into a prompt.
    const shared = sharesHome()
    const list = (noteFeed ?? []).filter((note) => !note.deleted_at && !(shared && note.scope === 'global'))
    return { any: list.length > 0, hits: rankMentionNotes(list, term, noteHits.query === term ? noteHits.hits : null, projectId) }
  }, [noteFeed, noteHits, projectId, term])
  const mentionTasks = useMemo(() => {
    if (term === null) return { any: false, hits: [] as TaskItem[] }
    const list = Object.values(taskFeed ?? {})
    return { any: list.length > 0, hits: rankMentionTasks(list, term, projectId, keyMatchesQuery) }
  }, [taskFeed, projectId, term])
  const hostPals = useMachinePals(listMachine)
  const recentPalIds = useRecentMentionPalIds()
  const palMentionsEnabled = useMemo(() => {
    if (!currentThreadId) return false
    if (palForThread(hostPals, currentThreadId)) return false
    if (canMentionPals !== undefined) return canMentionPals
    return supportsThreadPalMentions(threadClientOrNull(currentThreadId, listMachine)?.info?.features)
  }, [currentThreadId, hostPals, canMentionPals, listMachine, listLive])
  const mentionPals = useMemo(() => {
    if (!palMentionsEnabled || term === null) return { any: false, hits: [] as Pal[], duplicateNames: new Set<string>() }
    const active = hostPals.filter((p) => p.status === 'active')
    if (active.length === 0) return { any: false, hits: [] as Pal[], duplicateNames: new Set<string>() }
    const nameCounts = new Map<string, number>()
    for (const p of active) {
      const key = p.profile.name.trim().toLowerCase()
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
    }
    const duplicateNames = new Set<string>()
    for (const [key, count] of nameCounts) if (count > 1) duplicateNames.add(key)
    return { any: active.some((p) => !p.hidden) || term.length > 0, hits: rankMentionPals(hostPals, term, recentPalIds, MENTION_KIND_LIMIT), duplicateNames }
  }, [palMentionsEnabled, hostPals, term, recentPalIds])
  const anyThread = !!mention && threads.length > (currentThreadId ? 1 : 0)
  const anyPlugin = mentionsOpen && skills.some((item) => item.enabled && item.scope === 'plugin')
  // Chips for kinds that can have results; none when there is only one kind to show.
  const chips = useMemo<MentionFilter[]>(() => {
    if (!mention) return []
    const available: Record<MentionKind, boolean> = { pal: mentionPals.any, thread: anyThread, note: mentionNotes.any, task: mentionTasks.any, file: !!projectId, folder: !!projectId, project: mentionProjects.any, model: mentionModels.any, plugin: anyPlugin }
    const kinds = MENTION_KINDS.filter((kind) => available[kind] || kind === filter)
    return kinds.length > 1 || filter !== 'all' ? ['all', ...kinds] : []
  }, [anyPlugin, anyThread, mention, filter, mentionPals.any, mentionNotes.any, mentionTasks.any, mentionProjects.any, mentionModels.any, projectId])

  /** The directory picker's rows: Use this folder first, then up, then the folders inside, filtered by the term. */
  const folderPickerRows = (): Item[] => {
    if (!projectId) return []
    const projectName = projects.find((project) => project.id === projectId)?.name
    const dirs = folderList.key === folderListKey ? folderList.dirs : []
    const open = dirs
      .flatMap((path) => { const score = fuzzyScore(basename(path), term ?? ''); return score == null ? [] : [{ path, score }] })
      .sort((a, b) => a.score - b.score || a.path.localeCompare(b.path))
      .map(({ path }): Item => ({ id: `folder-open:${path}`, type: 'folder', path, browse: 'open' }))
    return [
      { id: `folder-use:${browseDir || '.'}`, type: 'folder', path: browseDir || '.', browse: 'use', ...(browseDir ? {} : projectName ? { label: projectName } : {}) },
      ...(browseDir ? [{ id: `folder-parent:${browseDir}`, type: 'folder' as const, path: parentPath(browseDir), browse: 'parent' as const }] : []),
      ...open,
    ]
  }

  const listed = useMemo<Item[]>(() => {
    if (hash) return pullHits
    if (mention && term !== null) {
      const byKind: Record<MentionKind, Item[]> = {
        pal: mentionPals.hits.map((pal) => ({ id: `pal:${pal.id}`, type: 'pal' as const, pal, duplicateName: mentionPals.duplicateNames.has(pal.profile.name.trim().toLowerCase()) })),
        thread: threadHits.map((hit) => ({ id: `thread:${hit.thread.id}`, type: 'thread' as const, ...hit })),
        note: mentionNotes.hits.map(({ note, snippet }) => ({ id: `note:${note.id}`, type: 'note' as const, note, snippet })),
        task: mentionTasks.hits.map((task) => ({ id: `task:${task.id}`, type: 'task' as const, task })),
        file: (files.query === term ? files.files : []).map((path) => ({ id: `file:${path}`, type: 'file' as const, path })),
        folder: filter === 'folder' ? folderPickerRows() : (files.query === term ? files.folders : []).map((path) => ({ id: `folder:${path}`, type: 'folder' as const, path })),
        project: mentionProjects.hits.map((project) => ({ id: `project:${project.id}`, type: 'project' as const, project })),
        model: mentionModels.hits.map(({ model, ambiguous }) => ({ id: `model:${model.kind}:${model.instance}:${model.model}`, type: 'model' as const, model, ambiguous })),
        plugin: rankSkills(skills, term, 12, 'plugin').map((s) => ({ id: `plugin:${s.path}`, type: 'plugin' as const, skill: s })),
      }
      if (filter !== 'all') return byKind[filter]
      const attached = attachments
        .filter((a) => a.part.type === 'attachment')
        .map((a) => ({ label: a.token.slice(1), name: a.part.type === 'attachment' ? a.part.name : '', mediaType: a.part.type === 'attachment' ? a.part.media_type : '' }))
        .map((a) => ({ ...a, title: attachmentViews?.get(a.label)?.title ?? a.name, preview: attachmentViews?.get(a.label)?.preview ?? null }))
        .filter((a) => attachmentsOnly || fuzzyScore(a.title, term) != null || fuzzyScore(a.label, term) != null || fuzzyScore(a.name, term) != null)
        .map((a) => ({ id: `attachment:${a.label}`, type: 'attachment' as const, ...a }))
      if (attachmentsOnly) return inPromptOrder(text, attached)
      // A few of each kind; when only one kind matches, all of it.
      const filled = MENTION_KINDS.filter((kind) => byKind[kind].length > 0).length + (attached.length ? 1 : 0)
      const cap = filled > 1 ? MENTION_ALL_PER_KIND : Infinity
      return [...attached, ...MENTION_KINDS.flatMap((kind) => byKind[kind].slice(0, cap))]
    }
    // The agent's own skills first, then other agents' folders as their own group (#219), then other machines' (#368).
    if (skill) return [...[...rankSkills(skills, skill.query), ...rankSkills(skills, skill.query, 12, 'skill', 'other')].map((s) => ({ id: `skill:${s.path}`, type: 'skill' as const, skill: s })), ...elsewhere]
    if (!slash) return []
    // Commands and skills are ranked together (a skill whose name starts with the query beats a command that only matched its
    // description) and cut to 16; each kind stays one group, the group with the best match first.
    const ranked = [
      ...(slash.skillOnly ? [] : commands.flatMap((command) => {
        const score = rowScore([command.name, command.label ?? ''], [command.hint], slash.query)
        return score == null ? [] : [{ item: { id: `command:${command.name}`, type: 'command' as const, command } as Item, score, kind: 0 }]
      })),
      ...scoreSkills(skills, slash.query, 16).map(({ skill: s, score }) => ({ item: { id: `skill:${s.path}`, type: 'skill' as const, skill: s } as Item, score, kind: 1 })),
    ].sort((a, b) => a.score - b.score || a.kind - b.kind).slice(0, 16)
    const first = ranked[0]?.kind ?? 0
    return [...ranked.filter((row) => row.kind === first), ...ranked.filter((row) => row.kind !== first)].map(({ item }) => item).concat(elsewhere)
  }, [mention, term, filter, attachmentsOnly, text, threadHits, files, folderList, folderListKey, browseDir, projects, projectId, skills, attachments, attachmentViews, skill, slash, commands, mentionPals, mentionNotes, mentionTasks, mentionProjects, mentionModels, elsewhere, hash, pullHits])

  const menuKey = hash ? `#${hash.start}` : mention ? `@${mention.start}` : skill ? `$${skill.start}` : slash ? `/${slash.start}` : null
  const pullsLoading = !!hash && hasClient && pullList.key !== pullKey
  const pluginsLoading = wantsPlugins && !!provider && hasClient && catalog.key !== catalogKey
  const pluginStatus = pluginsLoading && provider?.kind === 'codex' ? 'Checking Codex plugins and online apps' : null
  const loading = attachmentsOnly ? false : hash
    ? pullsLoading
    : mention && term !== null
      ? hasClient && ((browsing && folderList.key !== folderListKey) || (searchFiles && files.query !== term) ||
        (searchThreads && found.query !== term) || (searchNotes && noteHits.query !== term) || pluginsLoading)
      : (!!skill || !!slash) && hasClient && catalog.key !== catalogKey
  const empty = hash
    ? pullsLoading
      ? pullLabels.loading
      : pullList.error
        ? `${pullLabels.title} could not be loaded from this machine`
        : hash.query.trim()
          ? `No ${pullNoun} match “${hash.query.trim()}”`
          : `No ${pullNoun} in this repository`
    : mention && term !== null
      ? loading
        ? pluginStatus ?? 'Searching'
        : attachmentsOnly ? 'No attachments in this draft' : mentionEmptyText(filter, term, !!projectId)
      : loading
        ? 'Loading agent skills'
        : skill
          ? 'No matching skills'
          : 'No matching commands or skills'

  // What the picker is typing right now (`@qu`, `$re`, `/co`, `#12`): never counted as an attachment itself.
  const trigger: Range | null = hash ? [hash.start, caret] : mention ? [mention.start, caret] : skill ? [skill.start, caret] : slash ? [slash.start, caret] : null
  /** The token an item stands for in the draft, when it has been picked; null for commands and anything not yet picked. */
  const tokenOf = (item: Item): string | null => {
    switch (item.type) {
      case 'pal': return mentionRefs.find((r) => r.part.path === palMentionPart({ id: item.pal.id, name: item.pal.profile.name }).path)?.token ?? null
      case 'note': return mentionRefs.find((r) => r.part.path === noteMentionPart({ id: item.note.id, title: noteTitle(item.note) }).path)?.token ?? null
      case 'task': return mentionRefs.find((r) => r.part.path === taskMentionPart(item.task).path)?.token ?? null
      case 'project': return mentionRefs.find((r) => r.part.path === projectMentionPart(item.project).path)?.token ?? null
      case 'model': return mentionRefs.find((r) => r.part.path === modelMentionPart({ ...item.model, label: item.model.displayName }).path)?.token ?? null
      case 'pull': return pullRefs.find((r) => pullReferenceIdentity(r.part) === pullReferenceIdentity(pullReferencePart(item.pr)))?.token ?? null
      case 'thread': return threadRefs.find((r) => r.part.thread_id === item.thread.id)?.token ?? null
      case 'file': return mentioned.has(item.path) ? `@${item.path}` : null
      case 'folder': return mentionRefs.find((r) => r.part.path === folderMentionPart(item.path, item.label).path)?.token ?? null
      case 'attachment': return `@${item.label}`
      case 'plugin': case 'skill': return skillReference(item.skill).token
      case 'command': case 'elsewhere': return null
    }
  }
  // Every token the editor can draw as a chip, so a mark (and a removal) sees the text exactly as the editor does.
  const knownTokens = (): string[] => [...new Set([
    ...mentionRefs.map((r) => r.token), ...threadRefs.map((r) => r.token), ...pullRefs.map((r) => r.token), ...[...mentioned].map((path) => `@${path}`),
    ...[...picked.values()].map((s) => skillReference(s).token), ...attachments.map((a) => a.token),
    ...listed.flatMap((item) => { const token = tokenOf(item); return token ? [token] : [] }),
  ])]
  const attachedIds = useMemo(() => {
    if (!listed.length || attachmentsOnly) return EMPTY_IDS
    const standing = standingTokens(text, knownTokens(), trigger)
    return new Set(listed.filter((item) => { if (item.type === 'folder' && item.browse && item.browse !== 'use') return false; const token = tokenOf(item); return !!token && standing.has(token) }).map((item) => item.id))
  },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listed, attachmentsOnly, text, mention?.start, skill?.start, slash?.start, hash?.start, caret, mentionRefs, threadRefs, pullRefs, mentioned, picked, attachments])

  // The @ list leads with what the draft already carries, as one group (#246). The highlight still starts where it did: on the
  // first row of the unsorted list, wherever that row moved to.
  const items = useMemo<Item[]>(() => (mention ? [...listed.filter((item) => attachedIds.has(item.id)), ...listed.filter((item) => !attachedIds.has(item.id))] : listed), [listed, attachedIds, mention !== null])
  const attachedCount = mention ? attachedIds.size : 0
  const deadSpacedMention =
    !!mention && !attachmentsOnly && mention.query.endsWith(' ') && !!term && !loading && items.length === 0
  const open = !composing && !!menuKey && dismissed !== menuKey && !deadSpacedMention
  useEffect(() => { if (open && instantClose) setInstantClose(false) }, [open, instantClose])
  useEffect(() => {
    if (dismissed !== null && dismissed !== menuKey) setDismissed(null)
  }, [dismissed, menuKey])
  const nextContinuation = useMemo<MentionContinuation | null>(() => {
    if (!open || !mention) return null
    const at = Math.max(0, Math.min(caret, text.length))
    const end = activeContinuation && activeContinuation.start === mention.start
      ? Math.max(activeContinuation.end, at)
      : at
    return { start: mention.start, end, text }
  }, [open, mention, activeContinuation, caret, text])
  useEffect(() => {
    setMentionContinuation((prev) =>
      prev?.start === nextContinuation?.start &&
      prev?.end === nextContinuation?.end &&
      prev?.text === nextContinuation?.text
        ? prev
        : nextContinuation,
    )
  }, [nextContinuation])
  const closeAfterEdit = () => {
    setMentionContinuation(null)
    if (menuKey) setDismissed(menuKey)
  }
  const itemIds = useMemo(() => items.map(item => item.id).join('|'), [items])
  const signature = `${menuKey}:${mention ? filter : ''}:${itemIds}`
  const index = sel.sig === signature ? sel.index : Math.max(0, items.findIndex((item) => item === listed[0]))

  const replace = (start: number, token: string, added?: TokenReference) => {
    // A pick made with the caret inside (or directly after) a fenced code block lands outside the block:
    // the trigger leaves the code and the chip opens a new line after the closing fence.
    const fenced = chipInsertionEdit(text, start, caret, token)
    let done: boolean
    if (fenced) {
      if (edit) done = edit(fenced.start, fenced.end, fenced.replacement, added ? [added] : undefined)
      else {
        setText(`${text.slice(0, fenced.start)}${fenced.replacement}${text.slice(fenced.end)}`)
        done = true
      }
    } else {
      // Whitespace already after the caret stands in for the token's own trailing space; the replacement takes it over so
      // the caret lands after it, ready for the next word, instead of gluing typing onto the chip.
      const end = /\s/.test(text[caret] ?? '') && token.endsWith(' ') ? caret + 1 : caret
      if (end > caret) token = token.slice(0, -1) + text[caret]
      // Closing punctuation right after the caret takes no space before it, so a
      // chip completed mid-sentence hugs the punctuation instead of leaving a gap.
      else if (token.endsWith(' ') && CLOSING_AFTER_CARET.test(text[caret] ?? '')) token = token.slice(0, -1)
      if (edit) done = edit(start, end, token, added ? [added] : undefined)
      else {
        setText(`${text.slice(0, start)}${token}${text.slice(end)}`)
        done = true
      }
    }
    if (done) closeAfterEdit()
    return done
  }

  /**
   * Picking an attached item again: its token (and the trigger text) leaves the draft in one undoable edit. Its chip reference
   * stays, as it does when the chip is deleted from the keyboard: `tokens` and `buildParts` only use references whose token is
   * in the text, and an undo that brings the token back must bring back its chip, its wire part and its check.
   */
  const detach = (token: string): boolean => {
    const change = removalEdit(text, token, trigger, knownTokens())
    if (!change) return false
    if (edit) edit(change.start, change.end, change.replacement)
    else setText(`${text.slice(0, change.start)}${change.replacement}${text.slice(change.end)}`)
    closeAfterEdit()
    return true
  }

  const pick = (i: number, instant = false) => {
    const item = items[i]
    if (!item) return
    setInstantClose(instant)
    // Drilling into a folder (or back up) never attaches it; only Use this folder, or a folder row under All, does.
    if (item.type === 'folder' && (item.browse === 'open' || item.browse === 'parent')) {
      if (mentionKey) setBrowse({ key: mentionKey, dir: item.path })
      return
    }
    if (attachedIds.has(item.id) && detach(tokenOf(item)!)) return
    if (item.type === 'pull' && hash) {
      const part = pullReferencePart(item.pr, listProject ?? projectId)
      const reference = createComposerPullReference(part, pullRefs, [...threadRefs.map((r) => r.token), ...mentionRefs.map((r) => r.token)])
      if (replace(hash.start, `${reference.token} `, pullReference(reference))) setPullRefs((list) => [...list.filter((r) => pullReferenceIdentity(r.part) !== pullReferenceIdentity(part)), reference])
    } else if (item.type === 'project' && mention) {
      const part = projectMentionPart(item.project)
      const reference = createComposerMentionReference(part, mentionRefs, threadRefs.map((r) => r.token))
      if (replace(mention.start, `${reference.token} `, mentionReference(reference))) setMentionRefs((list) => [...list.filter((r) => r.part.path !== part.path), reference])
    } else if (item.type === 'pal' && mention) {
      const part = palMentionPart({ id: item.pal.id, name: item.pal.profile.name })
      const reference = createComposerMentionReference(part, mentionRefs, threadRefs.map((r) => r.token))
      if (replace(mention.start, `${reference.token} `, mentionReference(reference))) {
        setMentionRefs((list) => [...list.filter((r) => r.part.path !== part.path), reference])
        recordPalMention(item.pal.id)
      }
    } else if (item.type === 'model' && mention) {
      const label = item.ambiguous ? `${item.model.displayName} · ${providerDisplayName(item.model.kind)}` : item.model.displayName
      const part = modelMentionPart({ kind: item.model.kind, instance: item.model.instance, model: item.model.model, label })
      const reference = createComposerMentionReference(part, mentionRefs, threadRefs.map((r) => r.token))
      if (replace(mention.start, `${reference.token} `, mentionReference(reference))) setMentionRefs((list) => [...list.filter((r) => r.part.path !== part.path), reference])
    } else if ((item.type === 'note' || item.type === 'task') && mention) {
      const part = item.type === 'note' ? noteMentionPart({ id: item.note.id, title: noteTitle(item.note) }) : taskMentionPart(item.task)
      const reference = createComposerMentionReference(part, mentionRefs, threadRefs.map(r => r.token))
      if (replace(mention.start, `${reference.token} `, mentionReference(reference))) setMentionRefs(list => [...list.filter(r => r.part.path !== part.path), reference])
    } else if (item.type === 'thread' && mention) {
      const project = projects.find((p) => p.id === item.thread.project_id)
      const reference = createComposerThreadReference(item.thread, threadRefs, project?.name ?? 'Free chat')
      if (replace(mention.start, `${reference.token} `, threadReference(reference))) setThreadRefs((list) => [...list.filter((r) => r.part.thread_id !== item.thread.id), reference])
    } else if (item.type === 'folder' && mention) {
      const part = folderMentionPart(item.path, item.label)
      const reference = createComposerMentionReference(part, mentionRefs, threadRefs.map((r) => r.token))
      if (replace(mention.start, `${reference.token} `, mentionReference(reference))) setMentionRefs((list) => [...list.filter((r) => r.part.path !== part.path), reference])
    } else if (item.type === 'file' && mention) {
      if (replace(mention.start, `@${item.path} `, fileReference(item.path))) setMentioned((set) => new Set(set).add(item.path))
    } else if (item.type === 'attachment' && mention) {
      replace(mention.start, `@${item.label} `)
    } else if (item.type === 'plugin' && mention) {
      if (replace(mention.start, `@${item.skill.display_name ?? item.skill.name} `, skillReference(item.skill))) setPicked((map) => new Map(map).set(item.skill.path, item.skill))
    } else if (item.type === 'command' && slash) {
      if (item.command.insert) replace(slash.start, `/${item.command.invocation ?? item.command.name} `)
      else if (!item.command.canRun || item.command.canRun()) { if (replace(slash.start, '')) item.command.run() }
    } else if (item.type === 'skill') {
      const trigger = skill ?? slash
      if (!trigger) return
      if (replace(trigger.start, `$${item.skill.name} `, skillReference(item.skill))) setPicked((map) => new Map(map).set(item.skill.name.toLowerCase(), item.skill))
    } else if (item.type === 'elsewhere') {
      // Nothing is inserted until the skill is on this chat's machine: a `$name` it can't resolve would reach the agent as text.
      copyElsewhere(item.skill)
    }
  }

  /**
   * Shift+Enter on a skill row (#857), a plugin row in the `@` list included: the trigger is replaced by the skill's instructions as plain text, front matter left
   * out, in one undoable edit, so the person edits exactly what the agent gets. The read goes through `skills.read`, which
   * opens only a skill that machine lists for this chat. If the typed trigger changed while it loaded, nothing is replaced.
   */
  const insertSkillText = (item: Extract<Item, { type: 'skill' | 'plugin' }>) => {
    const trigger = skill ?? slash ?? mention
    const client = listClient()
    if (!trigger || !provider || skillText) return
    if (!client) {
      toast(`Couldn't insert ${item.skill.name}: its computer is offline.`)
      return
    }
    const start = trigger.start, typed = text.slice(start, caret), name = item.skill.name
    setSkillText(item.skill.path)
    void client.call('skills.read', { path: item.skill.path, project_id: skillsProject, provider: provider.kind, instance: provider.instance, max_bytes: SKILL_TEXT_MAX_BYTES })
      .then(({ read }) => {
        const now = textNow.current
        const change = skillTextInsertion(name, read, now, start, typed)
        if ('refusal' in change) return toast(change.refusal)
        // A false edit (no laid-out editor, read-only, a native throw) must not drop the loaded text: the
        // text state takes it instead, as chip insertion does when the composer's tab is behind another.
        if (!edit || !edit(change.start, change.end, change.body)) setText(`${now.slice(0, change.start)}${change.body}${now.slice(change.end)}`)
        setMentionContinuation(null)
      })
      .catch((error) => toastProblem(error, { action: `insert ${name} as text` }))
      .finally(() => setSkillText(null))
  }

  const copyElsewhere = (target: ElsewhereSkill) => {
    if (!here || !menuKey) return
    const name = target.entry.name
    insertAfterCopy.current = { name, menuKey }
    void copySkillHere(target, here.id, listClient(), provider?.kind)
      .then(() => setCatalogEpoch((n) => n + 1))
      .catch((error) => {
        if (insertAfterCopy.current?.name === name) insertAfterCopy.current = null
        toastProblem(error, { action: `copy ${name} to ${here.name}`, retry: () => copyElsewhere(target) })
      })
  }

  // A copied skill is inserted when the re-read catalog lists it, if its `/` or `$` is still the one being typed.
  useEffect(() => {
    const want = insertAfterCopy.current
    if (!want) return
    const found = skills.find((item) => item.enabled && item.scope !== 'plugin' && !item.home && item.name.toLowerCase() === want.name.toLowerCase())
    if (!found) return
    insertAfterCopy.current = null
    const trigger = skill ?? slash
    if (!trigger || menuKey !== want.menuKey) return
    if (replace(trigger.start, `$${found.name} `, skillReference(found))) setPicked((map) => new Map(map).set(found.name.toLowerCase(), found))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skills])

  /** Show one kind (or All). A typed `note:` prefix gives way to the chip. */
  const selectFilter = (next: MentionFilter) => {
    if (!mention || !scope) return
    setChip({ key: `@${mention.start}`, filter: next })
    if (scope.kind && scope.kind !== next) {
      const from = mention.start + 1
      if (edit) edit(from, from + scope.prefixLength, '')
      else setText(`${text.slice(0, from)}${text.slice(from + scope.prefixLength)}`)
    }
  }

  /** Keys the textarea forwards while the list is up; true when handled. */
  const onKey = (raw: string, shift: boolean, ctrl = false, alt = false, cmd = false): boolean => {
    if (!open) return false
    // ←/→ switch the picker's chips until a term is typed; after that, and with a modifier, they move the caret.
    if (mention && chips.length > 1 && mentionArrowsSwitchChips(mention.query) && (raw === 'left' || raw === 'right') && !shift && !ctrl && !alt && !cmd) {
      const at = Math.max(0, chips.indexOf(filter))
      selectFilter(chips[(at + (raw === 'right' ? 1 : -1) + chips.length) % chips.length]!)
      return true
    }
    // ⌃N/⌃P are additional shortcuts for moving the list (macOS only: elsewhere Ctrl+N is a new thread).
    const emacs = ctrl && isMacKeys()
    const key = emacs && raw === 'n' ? 'down' : emacs && raw === 'p' ? 'up' : raw
    if (key === 'escape') {
      setMentionContinuation(null)
      setDismissed(menuKey)
      setInstantClose(true)
      return true
    }
    if (!items.length) return false
    if (key === 'down' || key === 'up') {
      const step = key === 'down' ? 1 : -1
      setSel(previous => ({ sig: signature, index: (index + step + items.length) % items.length }))
      return true
    }
    if (key === 'enter' && !shift) {
      pick(index, true)
      return true
    }
    const highlighted = items[index]
    if (key === 'enter' && shift && !ctrl && !alt && !cmd && (highlighted?.type === 'skill' || (highlighted?.type === 'plugin' && highlighted.skill.path !== COMPUTER_MENTION_PATH))) {
      insertSkillText(highlighted)
      return true
    }
    // Only plain Tab picks: a modified Tab belongs to the system or the app
    // (switching windows or tabs, moving focus backwards), so it stands down
    // unhandled, as modified arrows do, and leaves the draft alone.
    if (key === 'tab' && !shift && !ctrl && !alt && !cmd) {
      // Native interception cancels the tab before it reaches the edit buffer.
      pick(index, true)
      return true
    }
    return false
  }

  const buildParts = (): ContentPart[] => {
    const skillItems = [...skills.filter((s) => !s.home), ...picked.values()]
    return convertTypedSlashSkills(buildStructuredTextParts(text, mentioned, skillItems, threadRefs, attachments, mentionRefs, pullRefs), skillItems)
  }

  const reset = () => {
    setMentioned(new Set())
    setPicked(new Map())
    setThreadRefs([])
    setMentionRefs([])
    setPullRefs([])
  }
  /** A chip the composer itself makes (a stored secret, a pointed-at element): registered as a mention, shown as `token`. */
  const addChip = (part: ComposerMentionReference['part'], token: string): TokenReference => {
    const reference = { token, part }
    setMentionRefs(list => [...list.filter(r => r.part.path !== part.path && r.token !== token), reference])
    return mentionReference(reference)
  }
  /** Insert a dropped thread's chip at the caret. */
  const insertThreadChip = (thread: Thread): boolean => {
    const project = getState().projects.find((p) => p.id === thread.project_id)
    const reference = createComposerThreadReference(thread, threadRefs, project?.name ?? 'Free chat')
    const token = `${reference.token} `
    const { start, end, replacement } = chipInsertionEdit(text, caret, caret, token) ?? { start: caret, end: caret, replacement: token }
    const done = edit ? edit(start, end, replacement, [threadReference(reference)]) : (setText(`${text.slice(0, start)}${replacement}${text.slice(end)}`), true)
    if (done) setThreadRefs((list) => [...list.filter((r) => r.part.thread_id !== reference.part.thread_id), reference])
    return done
  }
  /**
   * Replace the thread links pasted into `value` at `offset` with their chips, all in one edit. `value` is the text with
   * the paste in it, which this render's `text` does not hold yet. The thread comes from the live list when it is there;
   * a link to a thread this client cannot see still chips, carrying the link's snapshot.
   */
  const insertThreadLinks = (value: string, offset: number, links: readonly PastedThreadLink[]): boolean => {
    const state = getState(), fences = fencedCodeRanges(value)
    const known = [...threadRefs]
    let start = -1, end = -1, replacement = ''
    for (const link of links) {
      const from = offset + link.start, to = offset + link.end
      // A link pasted inside a fenced code block is sample text; it stays literal instead of chipping.
      if (fences.some((fence) => from < fence.end && to > fence.start)) continue
      const thread = state.threads.find((th) => th.id === link.threadId && (!link.machineId || (th as { machineId?: string }).machineId === link.machineId || !(th as { machineId?: string }).machineId))
      const project = thread ? state.projects.find((p) => p.id === thread.project_id)?.name ?? 'Free chat' : undefined
      let reference = createComposerThreadReference(thread ?? { id: link.threadId, title: link.title ?? '', project_id: '' }, known, project)
      if (!known.includes(reference)) {
        if (!thread) reference = { token: reference.token, part: { type: 'thread_reference', thread_id: link.threadId, title: threadReferenceLabel({ title: link.title ?? '' }), ...(link.agent ? { agent: link.agent } : {}), ...(link.folder ? { folder: link.folder } : {}) } }
        known.push(reference)
      }
      replacement += `${start < 0 ? '' : value.slice(end, from)}${reference.token} `
      if (start < 0) start = from
      end = to
    }
    if (start < 0) return false
    const added = known.slice(threadRefs.length)
    const done = edit ? edit(start, end, replacement, added.map(threadReference)) : (setText(`${value.slice(0, start)}${replacement}${value.slice(end)}`), true)
    if (done && added.length) setThreadRefs((list) => [...list.filter((r) => !added.some((next) => next.part.thread_id === r.part.thread_id)), ...added])
    return done
  }
  /** Insert folder chips at the caret in one edit (dropped folders, or ones picked from the attach menu). */
  const insertFolderChips = (paths: readonly string[]): boolean => {
    if (!paths.length) return false
    const references: ComposerMentionReference[] = []
    for (const path of paths) {
      const part = folderMentionPart(path)
      if (references.some((r) => r.part.path === part.path)) continue
      references.push(createComposerMentionReference(part, [...mentionRefs, ...references], threadRefs.map((r) => r.token)))
    }
    const token = references.map((r) => `${r.token} `).join('')
    const fenced = chipInsertionEdit(text, caret, caret, token)
    const done = fenced
      ? edit ? edit(fenced.start, fenced.end, fenced.replacement, references.map((r) => mentionReference(r))) : (setText(`${text.slice(0, fenced.start)}${fenced.replacement}${text.slice(fenced.end)}`), true)
      : edit ? edit(caret, caret, token, references.map((r) => mentionReference(r))) : (setText(`${text.slice(0, caret)}${token}${text.slice(caret)}`), true)
    if (done) setMentionRefs((list) => [...list.filter((r) => !references.some((next) => next.part.path === r.part.path)), ...references])
    return done
  }
  const snapshot = (): DraftReferences => ({ mentioned, picked, threads: threadRefs, mentions: mentionRefs, pulls: pullRefs })
  /** Adds a sent draft's chips back (a failed send's Edit); setters only, so a stale closure is safe. */
  const restore = (refs: DraftReferences) => {
    setMentioned(set => new Set([...set, ...refs.mentioned]))
    setPicked(map => new Map([...map, ...refs.picked]))
    setThreadRefs(list => [...list.filter(r => !refs.threads.some(t => t.part.thread_id === r.part.thread_id)), ...refs.threads])
    setMentionRefs(list => [...list.filter(r => !refs.mentions.some(m => m.part.path === r.part.path)), ...refs.mentions])
    setPullRefs(list => [...list.filter(r => !refs.pulls.some(p => pullReferenceIdentity(p.part) === pullReferenceIdentity(r.part))), ...refs.pulls])
  }

  /** `width` is the composer card's width from a layout observer; unmeasured, the list sizes to its content (never wider than the window). */
  const menu = (width: number | null) =>
    <PopupPresence instant={instantClose || deadSpacedMention || !trigger}>{open && <CompletionList
      width={width}
      items={items}
      index={index}
      grouped={!mention || filter === 'all'}
      attached={attachedIds}
      attachedCount={attachedCount}
      chips={mention && !attachmentsOnly ? chips : []}
      filter={filter}
      onFilter={selectFilter}
      empty={empty}
      spoken={completionSpoken(hash ? hash.query : mention ? term ?? '' : skill ? skill.query : slash ? slash.query : '', items.length, empty, loading, hash ? pullNoun : 'suggestions')}
      loading={loading}
      pluginStatus={pluginStatus}
      machineId={listMachine}
      projects={projects}
      threads={threads}
      onHover={(i) => setSel({ sig: signature, index: i })}
      onPick={pick}
      skillText={skillText}
    />}</PopupPresence>

  const references = useMemo(() => {
    if (mentionRefs.length === 0 && threadRefs.length === 0 && pullRefs.length === 0 && mentioned.size === 0 && picked.size === 0) return NO_TOKENS
    return [
      ...mentionRefs.map(r => { const ref = parseKokoMention(r.part.path); return mentionReference(r, ref?.kind === 'note' && deletedNoteIds.has(ref.id)) }),
      ...threadRefs.map(threadReference),
      ...pullRefs.map(pullReference),
      ...[...mentioned].map(fileReference),
      ...[...picked.values()].map(skillReference),
    ]
  }, [mentionRefs, threadRefs, pullRefs, mentioned, picked, deletedNoteIds])
  const tokens = useMemo(() => references.length ? references.filter(r => text.includes(r.token)) : NO_TOKENS, [references, text])
  // `open` needs rows (the stray-typing and held-card guards); `menuOpen` is the
  // list on screen even empty, which Escape still dismisses first (#735).
  return { menu, onKey, buildParts, reset, snapshot, restore, addChip, insertThreadChip, insertThreadLinks, insertFolderChips, tokens, open: open && items.length > 0, menuOpen: open, insertingSkillText: skillText !== null }
}

const EMPTY_THREADS: Thread[] = []
const EMPTY_PROJECTS: Project[] = []
const EMPTY_IDS = new Set<string>()
const NO_TOKENS: TokenReference[] = []
const NO_NOTES: NoteSummary[] = []
const NO_TASKS: Record<string, TaskItem> = {}
const NO_HITS: ReadonlyMap<NoteId, string> = new Map()

function mentionEmptyText(filter: MentionFilter, term: string, hasProject: boolean): string {
  const query = term.trim()
  switch (filter) {
    case 'all':
      return query ? `No results for “${query}”` : 'Type to search pals, threads, notes, tasks, files, folders, projects, and models'
    case 'pal':
      return query ? 'No matching Pals' : 'No Pals on this machine'
    case 'thread':
      return query ? 'No matching threads' : 'No other threads yet'
    case 'note':
      return query ? 'No matching notes' : 'No notes yet'
    case 'task':
      return query ? 'No matching tasks' : 'No tasks yet'
    case 'file':
      return !hasProject ? 'Open a project chat to mention its files' : query ? 'No matching files' : 'No files in this project'
    case 'folder':
      return !hasProject ? 'Open a project chat to mention its folders' : query ? 'No matching folders here' : 'No folders in this project'
    case 'project':
      return query ? 'No matching projects' : 'No other projects on this machine'
    case 'model':
      return query ? 'No matching models' : 'No models on this machine'
    case 'plugin':
      return query ? 'No matching plugins' : 'No plugins for this agent'
  }
}

function sectionOf(item: Item | undefined): string | null {
  if (!item) return null
  switch (item.type) {
    case 'pal': return 'Pals'
    case 'thread': return 'Threads'
    case 'note': return 'Notes'
    case 'task': return 'Tasks'
    case 'attachment': return 'Attachments'
    case 'file': return 'Files'
    case 'folder': return 'Folders'
    case 'project': return 'Projects'
    case 'model': return 'Models'
    case 'pull': return item.labels.section
    case 'command': return 'Commands'
    case 'plugin': return 'Plugins'
    case 'elsewhere': return `On ${item.skill.source.name}`
    case 'skill': return item.skill.home ? 'Other agents' : 'Skills'
    default: return 'Skills'
  }
}

/**
 * The row's leading glyph (`views/Composer.tsx`): `[&_[stroke]]:[stroke-width:2]` on everything but tasks and `text-foreground/85`
 * (full ink when active). Files and attachments are `FileEntryIcon`s and keep their own type colour (`FILE_ICON_COLOR_CLASS_BY_ICON_NAME`).
 */
function RowIcon({ item, active, machineId }: { item: Item; active: boolean; machineId?: MachineId }) {
  const t = useTheme()
  if (item.type === 'pal') return <PalAvatar pal={item.pal} machineId={machineId} size={20} />
  if (item.type === 'task') return <StatusGlyph status={item.task.status} />
  if (item.type === 'file' || item.type === 'attachment') {
    const kind = item.type === 'file' ? getFileIconName(item.path) : getAttachmentIconName({ name: item.name, mimeType: item.mediaType })
    const color = fileIconColors[kind] ?? t.text
    return <Icon source={menuFileIcons[kind] ?? menuFileIcons['code-brackets']!} size={16} color={color} />
  }
  // A skill on another machine is dimmed until it is copied here.
  const color = active ? t.text : t.v('--color-text-foreground'), style = { opacity: item.type === 'elsewhere' ? 0.45 : active ? 1 : 0.85 }
  const source =
    item.type === 'thread' ? G.message
      : item.type === 'pull' ? G.pullRequest
        : item.type === 'project' || item.type === 'folder' ? G.folder
          : item.type === 'model' ? G.model
            : item.type === 'note' ? G.note
              : item.type === 'command' ? item.command.icon
                : item.type === 'skill' || item.type === 'elsewhere' ? G.skill
                  : item.type === 'plugin' ? (item.skill.path === COMPUTER_MENTION_PATH ? G.laptop : item.skill.path === BROWSER_MENTION_PATH ? T.agentBrowser : G.plugin)
                    : G.file
  return <Icon source={source} size={16} color={color} style={style} />
}

/** What a row is called: its note, task or thread title, the file's name, an attachment's display name. */
function itemTitle(item: Item): string {
  switch (item.type) {
    case 'pal': return item.pal.profile.name || 'Untitled Pal'
    case 'note': return noteTitle(item.note)
    case 'task': return item.task.title.trim() || 'Untitled task'
    case 'thread': return item.thread.title || 'Untitled thread'
    case 'pull': return item.labels.title
    case 'project': return item.project.name
    case 'model': return item.model.displayName
    case 'attachment': return item.title
    case 'file': return basename(item.path)
    case 'folder': return item.browse === 'use' ? 'Use this folder' : item.browse === 'parent' ? '..' : item.label ?? basename(item.path)
    case 'command': return item.command.label ?? titleCase(item.command.name)
    case 'elsewhere': return item.skill.entry.display_name || titleCase(item.skill.entry.name)
    default: return item.skill.display_name ?? titleCase(item.skill.name)
  }
}

function CompletionList({
  leaving,
  onLeft,
  width,
  items,
  index,
  grouped,
  attached,
  attachedCount,
  chips,
  filter,
  onFilter,
  empty,
  spoken,
  loading,
  pluginStatus,
  machineId,
  projects,
  threads,
  onHover,
  onPick,
  skillText,
}: PopupExit & {
  width: number | null
  items: Item[]
  index: number
  grouped: boolean
  /** The ids of the rows already in the draft. */
  attached: ReadonlySet<string>
  /** How many leading rows are attached: they are drawn as one inset group. */
  attachedCount: number
  chips: MentionFilter[]
  filter: MentionFilter
  onFilter: (filter: MentionFilter) => void
  empty: string
  spoken: string
  loading: boolean
  pluginStatus: string | null
  machineId?: MachineId
  projects: { id: string; name: string }[]
  threads: Thread[]
  onHover: (i: number) => void
  onPick: (i: number) => void
  /** The path of the skill being read to insert as text, if any. */
  skillText: string | null
}) {
  const t = useTheme()
  const controls = useControls()
  const { width: windowWidth, height: windowHeight } = useNativeWindowSize()
  const lookups = useMemo(() => ({
    projects: Object.fromEntries(projects.map((p) => [p.id, p])),
    threads: Object.fromEntries(threads.map((th) => [th.id, th])),
  }), [projects, threads])
  const projectName = (id: string | null | undefined) => (id && !isFreeChatProject(id) ? lookups.projects[id]?.name : undefined)
  // Ten 36px rows, one section label and the 6px list padding: the compact row must not push Agents below the fold.
  const listMax = 402
  const capped = windowHeight * 0.5 < listMax && items.length > 9
  return (
    // The shared popup layer, so the list frosts like every menu on glass (ADE-71). It takes no focus: the composer keeps typing.
    <PopupLayer
      leaving={leaving}
      onLeft={onLeft}
      kind="menu"
      side="top"
      align="start"
      sideOffset={8}
      collisionPadding={8}
      testId="completion"
      style={{ ...popoverStyle(t), borderRadius: PICKER_RADIUS, display: 'flex', flexDirection: 'column', ...(width === null ? {} : { width: Math.min(width, windowWidth - 16) }), maxWidth: windowWidth - 16, overflow: 'hidden' }}
    >
      <div testId="completion-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {chips.length > 1 && <MentionChips chips={chips.map((id) => ({ id, label: MENTION_FILTER_LABEL[id] }))} active={filter} onSelect={onFilter} />}
      <div edgeFade={capped && EDGE_FADE ? { bottom: 28 } : undefined} style={{ display: 'flex', flexDirection: 'column', padding: 6, overflowY: 'scroll', minHeight: 0, maxHeight: Math.min(listMax, windowHeight * 0.5) }}>
      {items.length === 0 ? (
        <div style={{ display: 'flex', paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8 }}>
          {loading ? <Working lineHeight={20} label={empty} /> : <Label color={muted(t, 0.6)} size={13} lineHeight={20}>{empty}</Label>}
        </div>
      ) : (
        <>
        {attachedCount > 0 && (
          <>
            <AttachedGroup
              rows={items.slice(0, attachedCount).map((item, i): AttachedRow => ({
                index: i,
                key: item.id,
                title: itemTitle(item),
                preview: item.type === 'attachment' ? item.preview : null,
                icon: <RowIcon item={item} active={i === index} machineId={machineId} />,
                hint: item.type === 'plugin' && item.skill.path !== COMPUTER_MENTION_PATH && (skillText === item.skill.path || (i === index && !skillText)) ? <SkillTextHint loading={skillText === item.skill.path} /> : undefined,
                trail: <Trailing item={item} projectName={projectName} scopeLabel={item.type === 'note' ? noteScopeLabel(item.note, lookups.projects as never, lookups.threads as never) : ''} />,
              }))}
              active={index}
              onHover={onHover}
              onPick={onPick}
            />
            {items.length > attachedCount && <div style={{ height: 4, flexShrink: 0 }} />}
          </>
        )}
        {items.slice(attachedCount).map((item, k) => {
          const i = k + attachedCount
          const active = i === index
          const isAttached = attached.has(item.id)
          const section = sectionOf(item)
          const title = itemTitle(item)
          const description =
            item.type === 'pal' ? (item.pal.profile.description || (item.duplicateName ? `Pal · ${item.pal.id.slice(0, 6)}` : null))
              : item.type === 'thread' ? item.snippet ?? (isFreeChatProject(item.thread.project_id) ? 'Free chat' : projectName(item.thread.project_id) ?? null)
              : item.type === 'pull' ? `${item.labels.number}${item.pr.author ? ` · ${item.pr.author}` : ''}`
                : item.type === 'project' ? item.project.path
                  : item.type === 'model' ? (item.model.model !== item.model.displayName ? item.model.model : item.model.description ?? null)
                    : item.type === 'note' ? item.snippet ?? item.note.preview
                      : item.type === 'attachment' ? (item.title === item.name ? null : item.name)
                        : item.type === 'folder' ? item.browse === 'use' ? item.path === '.' ? item.label ?? 'Project folder' : item.path : item.browse === 'parent' ? item.path || 'Project folder' : null
                          : item.type === 'command' ? item.command.hint
                          : item.type === 'skill' || item.type === 'plugin' ? item.skill.description
                            : item.type === 'elsewhere' ? item.skill.entry.description
                              : null
          const dim = item.type === 'elsewhere'
          return (
            <div key={item.id} style={{ display: 'flex', flexDirection: 'column' }}>
              {grouped && (i === attachedCount || section !== sectionOf(items[i - 1])) && <SectionLabel first={i === 0}>{section!}</SectionLabel>}
              <div
                testId={`completion-${i}`}
                aria-selected={active}
                aria-checked={isAttached}
                onMouseMove={() => !active && onHover(i)}
                onClick={() => onPick(i)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  minHeight: 36,
                  paddingLeft: 10,
                  paddingRight: 10,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderRadius: 8,
                  cursor: 'pointer',
                  // Attached rows carry the selected tint (spec §5); the keyboard or pointer row steps it up.
                  ...(isAttached ? { backgroundColor: active ? controls.primary.hover : controls.optionSelected } : active ? { backgroundColor: t.buttonSecondary } : {}),
                  hover: { backgroundColor: isAttached ? controls.primary.hover : active ? t.buttonSecondary : t.buttonSecondaryHover },
                }}
              >
                <div style={{ display: 'flex', width: item.type === 'pal' ? 20 : 16, height: item.type === 'pal' ? 20 : 16, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
                  <RowIcon item={item} active={active} machineId={machineId} />
                </div>
                <div testId={active ? 'completion-selected' : undefined} style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, overflow: 'hidden' }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexGrow: 1, minWidth: 0, overflow: 'hidden' }}>
                    {item.type === 'task' && <Label color={muted(t, 0.6)} size={13} style={{ flexShrink: 0 }}>{item.task.key}</Label>}
                    <Label color={dim ? muted(t, 0.55) : t.text} truncate style={{ flexShrink: 0, maxWidth: '60%' }}>
                      {title}
                    </Label>
                    {description && description !== title && (
                      <Label color={muted(t, dim ? 0.4 : 0.7)} truncate style={{ flexGrow: 1 }}>
                        {description}
                      </Label>
                    )}
                  </div>
                  {(item.type === 'skill' || (item.type === 'plugin' && item.skill.path !== COMPUTER_MENTION_PATH)) && (skillText === item.skill.path || (active && !skillText)) && (
                    <SkillTextHint loading={skillText === item.skill.path} />
                  )}
                  <Trailing item={item} projectName={projectName} scopeLabel={item.type === 'note' ? noteScopeLabel(item.note, lookups.projects as never, lookups.threads as never) : ''} />
                  {isAttached && <AttachedMark testId={`completion-attached-${i}`} />}
                </div>
              </div>
            </div>
          )
        })}
        </>
      )}
      </div>
      {items.length > 0 && pluginStatus && <div style={{ display: 'flex', paddingLeft: 16, paddingRight: 16, paddingTop: 6, paddingBottom: 6 }}>
        <Working lineHeight={20} label={pluginStatus} />
      </div>}
    </PopupLayer>
  )
}

/** The right-hand column of a row: agent and age, state, scope, path or source, at 45% ink. */
function Trailing({ item, projectName, scopeLabel }: { item: Item; projectName: (id: string | null | undefined) => string | undefined; scopeLabel: string }) {
  const t = useTheme()
  const tail = (text: string, mono = false) => <Label color={muted(t, mono ? 0.4 : 0.45)} size={13} truncate style={{ flexShrink: 0, maxWidth: '38%' }} {...(mono ? { font: FONT_MONO } : {})}>{text}</Label>
  switch (item.type) {
    case 'pal': return tail(item.duplicateName ? `Pal · ${item.pal.id.slice(0, 6)}` : 'Pal')
    case 'attachment': return tail('@' + item.label, true)
    case 'thread': {
      const age = threadAgeLabel(item.thread.updated_at)
      return tail(age ? `${threadAgentLabel(item.thread)} · ${age}` : threadAgentLabel(item.thread))
    }
    case 'pull': return tail(item.linked ? 'Linked' : item.pr.is_draft ? 'Draft' : item.pr.state.charAt(0) + item.pr.state.slice(1).toLowerCase())
    // The full path is already the row's secondary text; a parent-path tail would repeat it.
    case 'project': return null
    case 'model': return tail(item.model.providerLabel)
    case 'file': return tail(parentPath(item.path))
    case 'folder': return item.browse === 'open' ? tail('Open') : item.browse ? null : tail(parentPath(item.path))
    case 'attachment': return null
    case 'command': return tail(`/${item.command.name}`, true)
    case 'elsewhere': return <CopyHere copying={item.copying} />
    case 'note': return <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexShrink: 0, maxWidth: '38%' }}>
      {(item.note.checklist?.total ?? 0) > 0 && <Label color={muted(t, 0.45)} size={13} style={{ flexShrink: 0 }}>{`${item.note.checklist!.done}/${item.note.checklist!.total}`}</Label>}
      <Label color={muted(t, 0.45)} size={13} truncate>{scopeLabel}</Label>
    </div>
    case 'task': return <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, maxWidth: '38%' }}>
      {item.task.priority !== 0 && <PriorityGlyph priority={item.task.priority} />}
      <Label color={muted(t, 0.45)} size={13} truncate>{item.task.scope === 'global' || !item.task.project_id ? 'Global' : projectName(item.task.project_id) ?? 'Project'}</Label>
    </div>
    default: return <Label color={muted(t, 0.55)} size={13} style={{ flexShrink: 0 }}>{skillSourceLabel(item.skill)}</Label>
  }
}

/** Shift+Enter on a skill row, named where the choice is made; the same slot reads as loading while the text loads. */
function SkillTextHint({ loading }: { loading: boolean }) {
  const t = useTheme()
  return <div testId={loading ? 'completion-skill-text-loading' : 'completion-insert-text'} style={{ display: 'flex', flexShrink: 0 }}>
    <Label color={muted(t, 0.45)} size={13}>{loading ? 'Inserting text…' : '⇧↩ Insert as text'}</Label>
  </div>
}

/** The trailing action of a skill on another machine: "Copy here", then "Copying…" until it lands. The row is the button. */
function CopyHere({ copying }: { copying: boolean }) {
  const t = useTheme()
  const controls = useControls()
  return <div testId={copying ? 'completion-copying' : 'completion-copy-here'} style={{ display: 'flex', flexShrink: 0 }}>
    <Label color={copying ? muted(t, 0.45) : controls.accentFg} size={13}>{copying ? 'Copying…' : 'Copy here'}</Label>
  </div>
}

/** A picked row outside the leading group (a `$` or `/` list): the check, which Enter turns into a removal. */
function AttachedMark({ testId }: { testId: string }) {
  const controls = useControls()
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
    <Icon source={G.check} size={14} color={controls.accentFg} />
  </div>
}
