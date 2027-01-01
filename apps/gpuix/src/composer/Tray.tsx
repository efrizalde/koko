import { Working } from '../kit/Working.tsx'
import { Tip } from '../nav/overlay.tsx'
// The home screen's tray docked on the composer (`LandingTray` in
// `views/Composer.tsx`, chips in `views/trayChips.tsx`, wiring in
// `views/Draft.tsx`): an attached Up next task, Checkout / New worktree, and
// the branch to start from. The project is picked by the new chat's headline
// (ADE-62), so it has no chip here. Menus open upward, 8px from the chip.
import { useEffect, useMemo, useState } from 'react'
import { Presence } from '../motion/Presence.tsx'
import { popTransform } from '../kit/Pop.tsx'
import { EASE } from '../motion/tokens.ts'
import { useControls } from '../kit/controls.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { PriorityGlyph } from '../tasks/Glyphs.tsx'
import { ink } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { Label, useTheme } from '../ui.tsx'
import { alpha } from '../transcript/kit.tsx'
import type { GitBranchesResult, MachineId, Project, ProjectId, TaskItem } from '../../../../packages/koko-client/src/types.ts'
import type { ReactNode } from 'react'
import { useApp, usePaneId } from '../state.ts'
import { useWindowChrome } from '../shell/windowChrome.ts'
import { PickerChip } from '../kit/PickerChip.tsx'
import { foldSearchText, matchFoldedSearchText, prepareSearchQuery, searchTextMatch } from '../../../../packages/koko-client/src/searchText.ts'
import { HighlightedLabel } from '../kit/HighlightedLabel.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { branchSpoken } from '../kit/branchSpoken.ts'
import { G } from './glyphs.ts'
import { CheckMark, muted, PickerItem, PickerLabel, PickerMenu, PickerSeparator } from './Menu.tsx'
import { loadBranches, patchDraft, useComposer } from './store.ts'
import { GroupBranchChip, ReposChip } from './GroupTray.tsx'
import { FoldersChip } from './FoldersTray.tsx'
import { isGroupProject } from '../../../../packages/koko-client/src/groups.ts'
import { A } from '../motion/actionGlyphs.ts'

export const COMPOSER_RADIUS = 19.2

/** `parentPath` in `views/Draft.tsx`: `…/projects` for the checkout hint. */
export function parentPath(p: string): string {
  const i = p.lastIndexOf('/')
  return i <= 0 ? p : '…/' + p.slice(p.slice(0, i).lastIndexOf('/') + 1, i)
}

/** Whether `LandingTray` draws anything: a free chat with no task attached has no chips, so the card sits alone. */
export const landingTrayShown = (projectId: ProjectId | null, task: TaskItem | null | undefined) => !!projectId || !!task

export function LandingTray({ inline = false, projectId, useWorktree, task, onRemoveTask, onBranchPicked, still = false, remote }: {
  inline?: boolean
  projectId: ProjectId | null
  /** The chat is made on another machine: its checkout of the project, whose branches the branch chip lists. */
  remote?: { machineId: MachineId; project: Project }
  useWorktree: boolean
  /** The Up next task attached to the message. */
  task?: TaskItem | null
  onRemoveTask?: () => void
  onBranchPicked: () => void
  /** A frozen copy (the send transition's ghost): no entrance and no loading. */
  still?: boolean
}) {
  const t = useTheme()
  const everyProject = useApp((s) => s.projects)
  const project = remote?.project ?? (projectId ? everyProject.find((p) => p.id === projectId) : undefined)
  // A group's folder is often not a repository itself, but every member is: worktree mode works, and the branch chip
  // speaks for the members (`GroupTray.tsx`).
  const group = isGroupProject(project)
  const draftKind = useComposer((d) => d.draft.provider?.kind)
  const draftMode = useComposer((d) => d.draft.mode)
  const isGit = remote ? remote.project.is_git : project?.is_git ?? false
  // The branches are the ones of the machine the chat runs on (its checkout's id, read through its own client).
  const branchProjectId = remote ? remote.project.id : projectId
  const branchMachine = remote?.machineId
  const active = useWindowChrome()?.active ?? true
  useEffect(() => {
    if (active && !still && branchProjectId && isGit && !group) void loadBranches(branchProjectId, branchMachine)
  }, [branchProjectId, branchMachine, isGit, group, still, active])
  // The chip stays through its 120 ms fade after ×; it is not animated away by a send (the tray leaves as a whole).
  const [shownTask, setShownTask] = useState(task ?? null)
  if (task && task !== shownTask) setShownTask(task)
  if (!landingTrayShown(projectId, task ?? shownTask)) return null
  const chips = (
    <>
      {shownTask && (
        <Presence show={!!task} enter={still ? undefined : popTransform()} exit={{ to: { opacity: 0 }, duration: 0.12, ease: EASE.out }} onGone={() => setShownTask(null)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: 1 }}>
          <AttachedTaskChip key={shownTask.id} task={shownTask} onRemove={onRemoveTask} />
          {project && <div style={{ width: 1, height: 16, flexShrink: 0, backgroundColor: ink(t, 0.06) }} />}
        </Presence>
      )}
      {project && <WorkspaceChip inline={inline} useWorktree={useWorktree} isGit={isGit || group} checkoutHint={parentPath(project.path)} />}
      {project && group && <GroupBranchChip project={project} choiceProjectId={projectId ?? project.id} machineId={branchMachine} useWorktree={useWorktree} still={still} />}
      {project && group && useWorktree && <ReposChip project={project} choiceProjectId={projectId ?? project.id} machineId={branchMachine} still={still} />}
      {project && isGit && !group && branchProjectId && <BranchChip onBranchPicked={onBranchPicked} inline={inline} projectId={branchProjectId} machineId={branchMachine} useWorktree={useWorktree} />}
      {/* Additional folders live on this machine's project; a chat made on another machine has its own. */}
      {project && !remote && <FoldersChip project={project} useWorktree={useWorktree} kind={draftKind} fullAccess={draftMode === 'full-access'} />}
    </>
  )
  return inline ? chips : <TrayFrame>{chips}</TrayFrame>
}

/** The attached task (spec §5): a selected chip with no chevron, its priority glyph and "KEY · Title", and a × that detaches it. */
function AttachedTaskChip({ task, onRemove }: { task: TaskItem; onRemove?: () => void }) {
  const c = useControls()
  return (
    <PickerChip
      testId="draft-attached-task"
      selected
      chevron={false}
      truncate
      maxWidth={252}
      label={`${task.key} ${task.title}, attached`}
      lead={<PriorityGlyph priority={task.priority} color={c.chip.selFg} />}
      style={{ paddingRight: 4 }}
    >
      <Label color={c.chip.selFg} size={13} lineHeight={18} weight={500} truncate style={{ maxWidth: 220 }}>{`${task.key} · ${task.title || 'Untitled task'}`}</Label>
      <IconButton testId="draft-attached-task-remove" size="sm" icon={A.removeTask} motion="removeTask" glyph={12} color={c.chip.selFg} label={`Remove ${task.key} from message`} onClick={() => onRemove?.()} style={{ width: 20, height: 20 }} />
    </PickerChip>
  )
}

/** `LandingTray`'s strip: the card's backing colour, rounded on top, 93.33% wide, holding chips. The task dock's tray is the same strip.
 *  Whole-window glass makes it the composer's stacked frost (`StackedPanel`): the same tint over a scene blur, a hairline rim and a
 *  top highlight, open at the bottom where the card continues it; never an opaque slab beside the translucent card. */
export function TrayFrame({ children, testId = 'landing-tray' }: { children: ReactNode; testId?: string }) {
  const t = useTheme()
  const g = useGlass()
  // `--composer-backing-surface` (`koko.css:12`, the light mix in `theme.logic`). With any glass on it takes the composer
  // card's own 90% (`--composer-surface`, `kit.css:2659`), so the strip is never an opaque slab above a translucent card.
  const solid = t.variant === 'dark' ? '#222222' : t.v('--composer-backing-surface')
  const backing = t.scope === 'none' ? solid : alpha(solid, 0.9)
  return (
    <div
      testId={testId}
      backdrop={frostBackdrop(g, 'composer', COMPOSER_RADIUS)}
      style={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        width: '93.33%',
        minHeight: 28,
        minWidth: 0,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: 4,
        paddingBottom: 4,
        borderTopLeftRadius: COMPOSER_RADIUS,
        borderTopRightRadius: COMPOSER_RADIUS,
        ...(g.on ? { borderWidth: 1, borderBottomWidth: 0, borderColor: g.frostRim, marginBottom: -1 } : {}),
        backgroundColor: frostFill(g, 'composer', backing, 'frostStacked'),
      }}
    >
      <GlassEdge radius={COMPOSER_RADIUS} color={g.frostHighlight} />
      {children}
    </div>
  )
}

function WorkspaceChip({ inline, useWorktree, isGit, checkoutHint }: { inline?: boolean; useWorktree: boolean; isGit: boolean; checkoutHint: string }) {
  return <WorkspaceTrayChip inline={inline} useWorktree={useWorktree} isGit={isGit} checkoutHint={checkoutHint} onChange={(worktree) => patchDraft({ worktree })} />
}

/** `WorkspaceTrayChip`: Checkout or a new worktree. */
export function WorkspaceTrayChip({ inline, useWorktree, isGit, checkoutHint, onChange }: { inline?: boolean; useWorktree: boolean; isGit: boolean; checkoutHint: string; onChange: (useWorktree: boolean) => void }) {
  const t = useTheme()
  return (
    <PickerMenu
      testId="tray-workspace"
      side="top"
      align="start"
      sideOffset={8}
      width={256}
      trigger={(open) => inline ? (
        <Tip label={useWorktree ? 'New worktree' : 'Checkout'} size={28}><div style={{ display: 'flex' }}><PickerChip bare icon={useWorktree ? A.checkoutWorktree : A.checkoutLocal} motion="checkoutPicker" open={open} chevron={false} /></div></Tip>
      ) : (
        <PickerChip bare icon={useWorktree ? A.checkoutWorktree : A.checkoutLocal} motion="checkoutPicker" open={open} truncate maxWidth={256}>{useWorktree ? 'New worktree' : 'Checkout'}</PickerChip>
      )}
    >
      <PickerLabel>Run in</PickerLabel>
      <PickerItem id="local" onSelect={() => onChange(false)}>
        <Icon source={G.laptop} size={14} color={t.text} />
        <Label color={t.text} truncate style={{ flexGrow: 1 }}>
          Checkout
        </Label>
        <Label color={muted(t, 0.7)} style={{ flexShrink: 0 }}>
          {checkoutHint}
        </Label>
        <CheckMark color={t.text} visible={!useWorktree} />
      </PickerItem>
      <PickerItem id="worktree" disabled={!isGit} onSelect={() => onChange(true)}>
        <Icon source={G.worktree} size={14} color={t.text} />
        <Label color={t.text} truncate style={{ flexGrow: 1 }}>
          New worktree
        </Label>
        {!isGit && (
          <Label color={muted(t, 0.7)} style={{ flexShrink: 0 }}>
            Needs git
          </Label>
        )}
        <CheckMark color={t.text} visible={useWorktree} />
      </PickerItem>
    </PickerMenu>
  )
}

function BranchChip({ inline, projectId, machineId, useWorktree, onBranchPicked }: { onBranchPicked: () => void; inline?: boolean; projectId: ProjectId; machineId?: MachineId | undefined; useWorktree: boolean }) {
  const branches = useComposer((d) => (d.branches?.projectId === projectId && d.branches.machineId === machineId ? d.branches.result : null))
  const fetching = useComposer((d) => d.branches?.projectId === projectId && d.branches.machineId === machineId && !!d.branches.fetching)
  const failed = useComposer((d) => d.branches?.projectId === projectId && d.branches.machineId === machineId && !!d.branches.failed)
  const paneId = usePaneId()
  const baseBranch = useApp(s => s.draft.baseBranch)
  return (
    <BranchTrayChip
      inline={inline}
      branches={branches}
      fetching={fetching}
      failed={failed}
      baseBranch={baseBranch}
      useWorktree={useWorktree}
      onOpen={() => void loadBranches(projectId, machineId, true)}
      onBranch={(name) => {
        patchDraft({ baseBranch: name }, paneId)
        // PickerMenu restores focus to its trigger synchronously when the row closes.
        queueMicrotask(onBranchPicked)
      }}
      onWorktree={(worktree) => patchDraft({ worktree }, paneId)}
    />
  )
}

/** The branch list never grows past this; it scrolls inside the menu instead. */
const LIST_HEIGHT = 280
const PAGE_SIZE = 32

/** `BranchTrayChip`: the branch to start from, and a worktree toggle. `branches` is null while they load; `fetching`
 *  while the remotes are fetched behind the list. Remote-tracking branches come after the local ones. */
export function BranchTrayChip({
  inline,
  branches,
  fetching = false,
  failed = false,
  baseBranch,
  useWorktree,
  onOpen,
  onBranch,
  onWorktree,
}: {
  inline?: boolean
  branches: GitBranchesResult | null
  fetching?: boolean
  /** The branch query failed, as opposed to succeeding with no candidates. */
  failed?: boolean
  baseBranch: string | null | undefined
  useWorktree: boolean
  onOpen: () => void
  /** An explicit pick for this draft, or null to follow the checkout at send time. */
  onBranch: (name: string | null) => void
  onWorktree: (useWorktree: boolean) => void
}) {
  const t = useTheme()
  const [query, setQuery] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const selected = baseBranch ?? (useWorktree ? branches?.remembered : null) ?? branches?.current
  // Clearing a worktree pick would restore its remembered base, which can differ from HEAD.
  const current = branches?.current ?? null
  const canUseCurrent = useWorktree ? current && selected !== current : !!baseBranch
  const shown = selected ?? 'Current branch'
  const [page, setPage] = useState(0)
  const searchable = !!query.trim()
  const index = useMemo(() => searchable ? branches?.branches.map(branch => ({
    branch, folded: foldSearchText(branch.name), exact: branch.name.normalize('NFC').toLowerCase(),
  })) : undefined, [branches, searchable])
  const matches = useMemo(() => {
    if (!index) return branches?.branches ?? []
    const needle = prepareSearchQuery(query)
    if (!needle.folded) return []
    const exact = []
    const folded = []
    for (const entry of index) {
      const match = matchFoldedSearchText(entry.folded, entry.exact, needle)
      if (match === null) continue
      if (match) exact.push(entry.branch)
      else folded.push(entry.branch)
    }
    return exact.concat(folded)
  }, [branches, index, query])
  const start = Math.min(page, Math.max(0, Math.ceil(matches.length / PAGE_SIZE) - 1)) * PAGE_SIZE
  const emptyText = `No branches match “${query.trim()}”`
  const spoken = branchSpoken({ query, matches: matches.length, start, shown: Math.min(PAGE_SIZE, matches.length - start), emptyText })
  return (
    <PickerMenu
      testId="tray-branch"
      side="top"
      align="start"
      sideOffset={8}
      width={288}
      maxHeight={440}
      open={menuOpen}
      onOpenChange={(open) => {
        setMenuOpen(open)
        setPage(0)
        setQuery('')
        if (open) onOpen()
      }}
      trigger={(open) => <PickerChip testId="tray-branch-chip" bare icon={A.branchPicker} motion="branchPicker" open={open} chevron={!inline} truncate maxWidth={inline ? 132 : 256}>{shown}</PickerChip>}
    >
      <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center' }}>
        <PickerLabel>{useWorktree ? 'Fork the worktree from' : 'Branch'}</PickerLabel>
        <div style={{ flexGrow: 1 }} />
        {fetching && (
          <Label color={muted(t, 0.6)} size={12} style={{ flexShrink: 0, paddingRight: 8 }}>
            Fetching…
          </Label>
        )}
      </div>
      {branches !== null && branches.branches.length > 0 && (
        <div style={{ display: 'flex', flexShrink: 0, paddingLeft: 4, paddingRight: 4, paddingBottom: 4 }}>
          <SearchField testId="tray-branch-search" label="Search branches" placeholder="Search branches" autoFocus width="100%" value={query} onChange={value => { setPage(0); setQuery(value) }}
            onSubmit={() => {
              const first = matches[start]
              if (!first) return
              onBranch(first.name)
              setMenuOpen(false)
            }} />
        </div>
      )}
      <div testId="tray-branch-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {branches === null ? (
        <PickerItem id="__loading" disabled onSelect={() => {}}>
          <Working size={14} label="Loading branches" />
        </PickerItem>
      ) : branches.branches.length === 0 ? (
        <>
          <PickerItem id="__empty" disabled onSelect={() => {}}>
            <Label color={t.textSecondary}>{failed ? "Couldn't load branches." : 'No branches found.'}</Label>
          </PickerItem>
          <PickerItem id="__refresh" testId="tray-branch-refresh" keepOpen onSelect={onOpen}>
            <Label color={t.text}>{failed ? 'Retry' : 'Refresh'}</Label>
          </PickerItem>
        </>
      ) : matches.length === 0 ? (
        <PickerItem id="__nomatch" disabled onSelect={() => {}}>
          <Label color={t.textSecondary} truncate>{emptyText}</Label>
        </PickerItem>
      ) : (
        // Only the current page registers menu items, regardless of repository size.
        <div key={start} style={{ display: 'flex', flexShrink: 0, flexDirection: 'column', maxHeight: LIST_HEIGHT, overflowY: 'scroll' }}>
          {matches.slice(start, start + PAGE_SIZE).map((b) => (
            <PickerItem key={b.name} testId={`tray-branch-item-${b.name}`} id={`branch:${b.name}`} onSelect={() => onBranch(b.name)}>
              <Icon source={G.branch} size={14} color={t.text} />
              <HighlightedLabel text={b.name} ranges={searchable ? searchTextMatch(b.name, query)?.ranges : undefined} color={t.text} style={{ flexGrow: 1 }} />
              {(b.is_current || b.remote) && (
                <Label color={muted(t, 0.7)} style={{ flexShrink: 0 }}>
                  {b.is_current ? 'current' : 'remote'}
                </Label>
              )}
              <CheckMark color={t.text} visible={selected === b.name} />
            </PickerItem>
          ))}
        </div>
      )}
      {matches.length > PAGE_SIZE && <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center', justifyContent: 'space-between' }}>
        <PickerItem id="__prev" keepOpen disabled={start === 0} onSelect={() => setPage(start / PAGE_SIZE - 1)}><Label color={t.text}>Previous</Label></PickerItem>
        <Label color={t.textSecondary} size={12}>{`${start + 1}–${Math.min(start + PAGE_SIZE, matches.length)} of ${matches.length}`}</Label>
        <PickerItem testId="tray-branch-next" id="__next" keepOpen disabled={start + PAGE_SIZE >= matches.length} onSelect={() => setPage(start / PAGE_SIZE + 1)}><Label color={t.text}>Next</Label></PickerItem>
      </div>}
      <PickerSeparator />
      {canUseCurrent && (
        <PickerItem id="__current" testId="tray-branch-current" onSelect={() => onBranch(useWorktree ? current : null)}>
          <Icon source={G.reset} size={14} color={t.text} />
          <Label color={t.text} style={{ flexShrink: 0 }}>Use current branch</Label>
          {current && <Label color={t.textSecondary} size={12} truncate>{current}</Label>}
        </PickerItem>
      )}
      <PickerItem id="__worktree" keepOpen onSelect={() => onWorktree(!useWorktree)} style={{ paddingLeft: 10, paddingRight: 10 }}>
        <Icon source={G.worktree} size={14} color={t.text} />
        <Label color={t.text} truncate style={{ flexGrow: 1 }}>
          Create a worktree from this branch
        </Label>
        <CheckMark color={t.text} visible={useWorktree} />
      </PickerItem>
    </PickerMenu>
  )
}

/** `ProjectTrayChip` for a task that belongs to no project: choose the one the run starts in. */
export function ProjectPickChip({ projectId, projects, onPick }: { projectId: ProjectId | null; projects: Project[]; onPick: (id: ProjectId) => void }) {
  const t = useTheme()
  const current = projects.find((p) => p.id === projectId)
  return (
    <PickerMenu
      testId="tray-project"
      side="top"
      align="start"
      sideOffset={8}
      minWidth={224}
      trigger={(open) => <PickerChip bare icon={A.folderPicker} motion="folderPicker" open={open} truncate maxWidth={256}>{current?.name ?? 'Choose a project'}</PickerChip>}
    >
      <PickerLabel>Run in</PickerLabel>
      {projects.map((p) => (
        <PickerItem key={p.id} id={p.id} onSelect={() => onPick(p.id)}>
          <Icon name="folder" size={18} color={t.text} style={{ opacity: 0.8 }} />
          <Label color={t.text} truncate style={{ flexGrow: 1 }}>
            {p.name}
          </Label>
          {p.id === projectId && <Icon source={G.checkBold} size={14} color={t.text} />}
        </PickerItem>
      ))}
    </PickerMenu>
  )
}
