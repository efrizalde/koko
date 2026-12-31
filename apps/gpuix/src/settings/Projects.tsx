// Settings -> Projects: per-project accordions covering repositories, extra folders,
// worktrees, context, settling rules, and coordinator overrides, plus a separate
// Global defaults sub-page for settings shared across all projects.
import { useGpuix } from '@gpuix/react'
import { homedir } from 'node:os'
import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AUTONOMY_OPTIONS,
  COORDINATOR_SETTINGS_COPY as COORD_COPY,
  WORKSPACE_OPTIONS,
  effectiveCoordinatorSettings,
  withOverrideField,
} from '../../../../packages/koko-client/src/coordinatorSettings.ts'
import { GROUP_COPY, isGroupProject } from '../../../../packages/koko-client/src/groups.ts'
import {
  ARCHIVE_SETTLED_AFTER_CHOICES,
  OLDER_AFTER_CHOICES,
  archiveSettledAfter,
  olderAfter,
} from '../../../../packages/koko-client/src/older.ts'
import { accessLabel, projectRoots, supportsProjectRoots } from '../../../../packages/koko-client/src/projectRoots.ts'
import { PROVISION_COPY } from '../../../../packages/koko-client/src/provision.ts'
import { ROTATION_COPY, rotationBudgetChoices } from '../../../../packages/koko-client/src/rotation.ts'
import {
  DEFAULT_BUILD_OUTPUT_FOLDERS,
  type ArchiveSettledAfter,
  type CleanupWorktree,
  type CleanupWorktreeCleanResult,
  type CleanupWorktreeUsage,
  type CoordinatorOverrides,
  type LeadAutonomy,
  type OlderAfter,
  type Project,
  type ProjectRoot,
  type RootAccess,
  type SettleAfter,
  type Space,
  type ThreadCleanupSettings,
  type WritingStyle,
} from '../../../../packages/koko-client/src/types.ts'
import { showDialog } from '../dialogs/store.ts'
import { addGroup, addRepository, cloneProject, cloneSupported } from '../groups/add.ts'
import { tildify } from '../groups/model.ts'
import { useGroupsSupported } from '../groups/store.ts'
import { Icon } from '../icons.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Badge } from '../kit/Badge.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { TextField } from '../kit/Field.tsx'
import { focusVisibleOutline } from '../kit/focusOutline.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { removeProject, renameProject } from '../nav/actions.ts'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { raisedFill, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { osLabels, pickFoldersDialog, revealQuietly } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { canProvision } from '../provision/targets.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { moveProjectToSpace, useSpaces } from '../spaces/store.ts'
import { getClient, getState, projectClientOrNull, requireProjectClient, set, useApp } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { PageBlock, Row, Section, SectionHeading, Select } from './controls.tsx'
import { customizedProp } from './customized.ts'
import type { ProjectPage } from './projectPages.ts'
import {
  folderName,
  folderText,
  parseFolders,
  projectSummaryBadges,
  rootAccessApplyParams,
  rootRemoveApplyParams,
  validateTaskPrefix,
  visibleProjects,
  worktreeDefaultChoice,
  worktreeDefaultValue,
  type WorktreeDefaultChoice,
} from './projectsModel.ts'
import {
  projectWorktreesSpoken,
  WORKTREES_EMPTY_BODY,
  WORKTREES_EMPTY_TITLE,
  WORKTREES_FAILED_BODY,
  WORKTREES_FAILED_TITLE,
} from './projectWorktreesSpoken.ts'
import { useResource } from './resource.ts'
import { SkeletonRows } from './skeletons.tsx'
import { formatBytes } from './Storage.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { worktreeCleanSpoken } from './worktreeCleanSpoken.ts'

export { parseFolders }

const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

const SETTLE_CHOICES: { value: SettleAfter; label: string }[] = [
  { value: 'never', label: 'Only when archived' },
  { value: 'thirty_minutes', label: 'After 30 minutes idle' },
  { value: 'two_hours', label: 'After 2 hours idle' },
  { value: 'one_day', label: 'After a day idle' },
]

const WRITING_STYLE_OPTIONS = [
  { value: 'repository', label: 'Repository conventions' },
  { value: 'conventional', label: 'Conventional Commits' },
  { value: 'custom', label: 'Custom' },
] as const

const WRITING_STYLE_HINT: Record<WritingStyle, string> = {
  repository: "Generated commit messages and pull request text match each project's recent commit subjects and pull request titles.",
  conventional: 'Generated commit messages and pull request titles use Conventional Commits, like feat(scope): description.',
  custom: 'Generated commit messages and pull request text follow your instructions below.',
}

const CUSTOM_WRITING_STYLE_MAX = 2000

const ROOT_ACCESS_OPTIONS = [
  { value: 'read_only', label: accessLabel('read_only') },
  { value: 'read_write', label: accessLabel('read_write') },
] as const

export function Projects({ page = 'projects' }: { page?: ProjectPage }) {
  const { settings } = useSettings()
  if (!settings) return null
  if (page === 'defaults') return <GlobalProjectDefaults />
  return <ProjectsList />
}

// ---- Global project defaults (separate sub-page) ----

function GlobalProjectDefaults() {
  const { settings: s, saving } = useSettings()
  const [draftStyle, setDraftStyle] = useState<string | null>(null)
  const pendingStyle = useRef<string | null>(null)
  const styleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const saveSourceControl = (patch: { writing_style?: WritingStyle; custom_writing_style?: string }) => {
    const current = latestSettings()?.source_control ?? { writing_style: 'repository' as WritingStyle }
    void updateSettings({ source_control: { ...current, ...patch } })
  }
  const flushStyle = () => {
    if (styleTimer.current) clearTimeout(styleTimer.current)
    styleTimer.current = null
    if (pendingStyle.current !== null) {
      saveSourceControl({ custom_writing_style: pendingStyle.current })
      pendingStyle.current = null
    }
  }
  useEffect(() => flushStyle, [])

  if (!s) return null
  const style = s.source_control?.writing_style ?? 'repository'
  const custom = draftStyle ?? s.source_control?.custom_writing_style ?? ''

  return <>
    <Section id="project-defaults-worktrees" title="Worktrees">
      <Row
        searchId="project-global-worktree-default" title="Use a worktree for new threads"
        description="Each thread gets its own branch and folder. Individual projects can override this."
        customized={customizedProp(s.worktrees_default, false, (worktrees_default) => void updateSettings({ worktrees_default }), saving)}
        shared="worktrees_default"
      >
        <Switch aria-label="Use a worktree for new threads" testId="projects-global-worktrees" checked={s.worktrees_default} onCheckedChange={(worktrees_default) => void updateSettings({ worktrees_default })} />
      </Row>
      <Row
        title="Fetch the base branch for new worktrees"
        description="A new worktree starts from the newest remote commit when the local base branch is only behind it. A slow or unreachable remote never blocks a chat."
        customized={customizedProp(s.fetch_base_branch ?? true, true, (fetch_base_branch) => void updateSettings({ fetch_base_branch }), saving)}
        shared="fetch_base_branch"
      >
        <Switch aria-label="Fetch the base branch for new worktrees" testId="projects-global-fetch-base" checked={s.fetch_base_branch ?? true} onCheckedChange={(fetch_base_branch) => void updateSettings({ fetch_base_branch })} />
      </Row>
      <Row
        title="Remove eligible archived worktrees"
        description="Automatically remove clean, merged worktrees after archiving. Keeps branches and conversation history; continuing restores the folder."
        customized={customizedProp(s.automatic_worktree_cleanup ?? false, false, (automatic_worktree_cleanup) => void updateSettings({ automatic_worktree_cleanup }), saving)}
        shared="automatic_worktree_cleanup"
      >
        <Switch aria-label="Remove eligible archived worktrees" testId="projects-global-cleanup" checked={s.automatic_worktree_cleanup ?? false} onCheckedChange={(automatic_worktree_cleanup) => void updateSettings({ automatic_worktree_cleanup })} />
      </Row>
    </Section>

    <Section id="project-defaults-threads" title="Settling and archiving">
      {s.older_after !== undefined && (
        <Row
          title="Auto-settle inactive threads"
          description="Default for all projects. Threads without a new turn settle into the Settled group. Pinned, working, waiting and unread threads stay active."
          shared="older_after"
        >
          <Select label="Auto-settle inactive threads" testId="projects-global-older-after" value={olderAfter(s)} onChange={(value) => void updateSettings({ older_after: value as OlderAfter })} options={[...OLDER_AFTER_CHOICES]} />
        </Row>
      )}
      {s.archive_settled_after !== undefined && (
        <Row
          title="Archive settled threads"
          description="Settled threads archive after this long. Snoozed, failed and schedule threads stay settled. Archived threads can be brought back."
          shared="archive_settled_after"
        >
          <Select label="Archive settled threads" testId="projects-global-archive-settled" value={archiveSettledAfter(s)} onChange={(value) => void updateSettings({ archive_settled_after: value as ArchiveSettledAfter })} options={[...ARCHIVE_SETTLED_AFTER_CHOICES]} />
        </Row>
      )}
    </Section>

    <Section id="project-defaults-source" title="Source control and memory">
      <Row title="Writing style" description={WRITING_STYLE_HINT[style]} shared="source_control">
        {style !== 'repository' && (
          <Button testId="projects-global-writing-style-reset" size="sm" variant="ghost" label="Reset writing style to repository conventions" onClick={() => saveSourceControl({ writing_style: 'repository' })}>
            Reset
          </Button>
        )}
        <Select label="Writing style" testId="projects-global-writing-style" value={style} onChange={(value) => { flushStyle(); saveSourceControl({ writing_style: value as WritingStyle }) }} options={[...WRITING_STYLE_OPTIONS]} />
      </Row>
      {style === 'custom' && (
        <Row
          title="Custom instructions"
          description="Saved automatically and kept when you switch styles. Wording only: the required format still applies."
          status={custom.length > CUSTOM_WRITING_STYLE_MAX - 200 ? `${custom.length} of ${CUSTOM_WRITING_STYLE_MAX} characters` : undefined}
        >
          <TextArea
            label="Custom writing style instructions"
            testId="projects-global-writing-style-custom"
            width={320}
            minRows={3}
            maxRows={6}
            placeholder="e.g. Sentence case, no prefixes, explain the why in two short sentences."
            value={custom}
            onChange={(value) => {
              const bounded = [...value].slice(0, CUSTOM_WRITING_STYLE_MAX).join('')
              setDraftStyle(bounded)
              pendingStyle.current = bounded
              if (styleTimer.current) clearTimeout(styleTimer.current)
              styleTimer.current = setTimeout(flushStyle, 600)
            }}
            onBlur={flushStyle}
          />
        </Row>
      )}
      {s.project_memory && (
        <Row
          title="Remember what agents learn"
          description="Koko saves the rules you give, decisions, fixes and finished work from your chats, and starts every new session in the same project with them."
        >
          <Badge variant="info" size="sm">Experimental</Badge>
          <Switch
            aria-label="Remember what agents learn"
            testId="projects-global-memory"
            checked={s.project_memory.enabled}
            onCheckedChange={(enabled) => void updateSettings({ project_memory: { enabled } })}
          />
        </Row>
      )}
    </Section>
  </>
}

// ---- Per-project accordions ----

function ProjectsList() {
  const { renderer } = useGpuix()
  const t = useTheme()
  const allProjects = useApp((s) => s.projects)
  const activeProjectId = useApp((s) => s.open.thread?.project_id ?? s.draft.projectId)
  const spaces = useSpaces((s) => (s.supported ? s.spaces : []))
  const groupsEnabled = useGroupsSupported()
  const cloneEnabled = cloneSupported()
  const [filter, setFilter] = useState('')

  const realProjects = visibleProjects(allProjects, '')
  const filtered = visibleProjects(allProjects, filter)

  const [expandedIds, setExpandedIds] = useState<string[]>(() => {
    const initial = realProjects.find((p) => p.id === activeProjectId)?.id ?? realProjects[0]?.id
    return initial ? [initial] : []
  })

  // If all open accordions disappeared after a remove and only one project remains, open it.
  useEffect(() => {
    setExpandedIds((prev) => {
      const stillPresent = prev.filter((id) => realProjects.some((p) => p.id === id))
      if (stillPresent.length > 0) return stillPresent.length === prev.length ? prev : stillPresent
      if (realProjects.length === 1) return [realProjects[0]!.id]
      return stillPresent
    })
  }, [realProjects.map((p) => p.id).join(',')])

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  const actions = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      {cloneEnabled && (
        <Button testId="projects-add-clone" size="sm" variant="ghost" onClick={cloneProject}>
          Clone
        </Button>
      )}
      {groupsEnabled && (
        <Button testId="projects-add-group" size="sm" variant="secondary" onClick={() => void addGroup(renderer)}>
          Add group
        </Button>
      )}
      <Button testId="projects-add-repo" size="sm" variant="primary" icon={N.plus} onClick={() => void addRepository(renderer)}>
        Add project
      </Button>
    </div>
  )

  return <>
    <SectionHeading
      id="project-list"
      title="Projects"
      titleAccessory={realProjects.length > 0 ? <Badge variant="secondary" size="sm">{String(realProjects.length)}</Badge> : undefined}
      accessory={actions}
    />
    {realProjects.length > 4 && (
      <PageBlock key="projects-filter">
        <div style={{ paddingBottom: 14 }}>
          <SearchField
            testId="projects-filter"
            label="Filter projects"
            placeholder="Filter by name, path, repository, or folder…"
            value={filter}
            onChange={setFilter}
            width="100%"
          />
        </div>
      </PageBlock>
    )}
    {realProjects.length === 0 ? (
      <Section title="Projects" hideTitle>
        <Row title="No projects yet" description="Add a folder, create a group of repositories, or clone from a Git address to get started.">
          <Button testId="projects-empty-add" size="sm" variant="primary" icon={N.plus} onClick={() => void addRepository(renderer)}>
            Add project
          </Button>
        </Row>
      </Section>
    ) : filtered.length === 0 ? (
      <PageBlock key="projects-filter-empty">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight }}>
          <Label color={t.textSecondary} size={14} lineHeight={21}>{`No projects match “${filter}”.`}</Label>
          <Button testId="projects-filter-clear" size="sm" variant="ghost" onClick={() => setFilter('')}>Clear filter</Button>
        </div>
      </PageBlock>
    ) : (
      filtered.map((project) => (
        <ProjectAccordion
          key={project.id}
          project={project}
          spaces={spaces}
          expanded={expandedIds.includes(project.id)}
          onToggle={() => toggleExpanded(project.id)}
        />
      ))
    )}
  </>
}

/**
 * Renders one project accordion as flat `PageBlock` segments inside the Settings `virtual-list`
 * so card edges, dividers, and scrolling stay identical to `<Section>`.
 */
function AccordionCard({
  id,
  expanded,
  header,
  children,
}: {
  id: string
  expanded: boolean
  header: ReactNode
  children?: ReactNode
}) {
  const t = useTheme()
  const g = useGlass()
  const { borderWidth: _border, borderRadius: _radius, ...card } = settingsCardStyle(t, g)
  const items = expanded ? [header, ...Children.toArray(children)] : [header]

  return <>
    {items.map((item, i) => {
      const first = i === 0
      const last = i === items.length - 1
      const corners = {
        borderTopLeftRadius: first ? 12 : 0,
        borderTopRightRadius: first ? 12 : 0,
        borderBottomLeftRadius: last ? 12 : 0,
        borderBottomRightRadius: last ? 12 : 0,
      }
      return (
        <PageBlock key={`${id}:${isValidElement(item) && item.key != null ? item.key : i}`}>
          <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: last ? 14 : 0 }}>
            <div
              style={{
                ...card,
                ...corners,
                borderLeftWidth: 1,
                borderRightWidth: 1,
                borderTopWidth: 1,
                borderBottomWidth: last ? 1 : 0,
                ...(t.scope === 'none' ? { overflow: 'hidden' as const } : {}),
              }}
            >
              {first && <GlassEdge radius={12} color={g.highlight} />}
              {item}
            </div>
          </div>
        </PageBlock>
      )
    })}
  </>
}

function Subheading({ label, accessory }: { label: string; accessory?: ReactNode }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingLeft: 18, paddingRight: 18, paddingTop: 9, paddingBottom: 9, backgroundColor: ink(t, 0.025) }}>
      <Label color={t.textSecondary} size={12} lineHeight={16} weight={600}>{label}</Label>
      {accessory}
    </div>
  )
}

function ProjectAccordion({
  project,
  spaces,
  expanded,
  onToggle,
}: {
  project: Project
  spaces: readonly Space[]
  expanded: boolean
  onToggle: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const g = useGlass()
  const { settings } = useSettings()
  const providers = useNav((s) => s.providers)
  const local = activeEnvironment().local
  const [busy, setBusy] = useState(false)
  const [coordOpen, setCoordOpen] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [removing, setRemoving] = useState(false)

  const group = isGroupProject(project)
  const members = project.members ?? []
  const roots = projectRoots(project)
  const client = projectClientOrNull(project.id)
  const rootsSupported = supportsProjectRoots(client?.info?.features)
  const shownPath = local ? tildify(project.path, homedir()) : project.path
  const badges = projectSummaryBadges(project, spaces)
  const cleanup = settings?.thread_cleanup?.[project.id] ?? {}
  const hasOmp = providers.some((p) => p.kind === 'omp') || !!settings?.providers?.omp
  const ompProfile = settings?.providers?.omp?.project_profiles?.[project.path]

  const updateProjectField = async (patch: Record<string, unknown>, action: string) => {
    if (busy) return
    setBusy(true)
    try {
      const updated = await requireProjectClient(project.id).call('projects.update', { project_id: project.id, ...patch })
      set({ projects: getState().projects.map((item) => (item.id === updated.id ? updated : item)) })
    } catch (e) {
      toastProblem(e, { action, projectId: project.id })
    } finally {
      setBusy(false)
    }
  }

  const updateCleanup = (patch: Partial<ThreadCleanupSettings>) => {
    const current = latestSettings()?.thread_cleanup ?? {}
    void updateSettings({ thread_cleanup: { ...current, [project.id]: { ...current[project.id], ...patch } } })
  }

  const changeOlderAfter = (value: string) => {
    const current = latestSettings()?.thread_cleanup ?? {}
    const next = { ...current[project.id] }
    if (value === 'inherit') delete next.older_after
    else next.older_after = value as OlderAfter
    void updateSettings({ thread_cleanup: { ...current, [project.id]: next } })
  }

  const changeOmpProfile = (value: string) => {
    const s = latestSettings()
    if (!s) return
    const current = s.providers.omp ?? { env: {} }
    const nextProfiles = { ...current.project_profiles }
    if (value) nextProfiles[project.path] = value
    else delete nextProfiles[project.path]
    void updateSettings({ providers: { ...s.providers, omp: { ...current, project_profiles: nextProfiles } } })
  }

  const addExtraFolders = async () => {
    if (!local) {
      showDialog({ kind: 'folders', projectId: project.id })
      return
    }
    try {
      const pick = await pickFoldersDialog()
      if (pick.kind === 'picked' && pick.paths.length > 0) {
        showDialog({ kind: 'folders', projectId: project.id, initialPaths: pick.paths })
      } else if (pick.kind === 'unsupported') {
        showDialog({ kind: 'folders', projectId: project.id })
      }
    } catch (e) {
      toastProblem(e, { action: 'choose folders', projectId: project.id })
    }
  }

  const changeRootAccess = async (root: ProjectRoot, access: RootAccess) => {
    if (busy || (root.access ?? 'read_only') === access) return
    setBusy(true)
    try {
      const updated = await requireProjectClient(project.id).call('projects.roots.apply', rootAccessApplyParams(project, root.id, access))
      set({ projects: getState().projects.map((item) => (item.id === updated.id ? updated : item)) })
    } catch (e) {
      toastProblem(e, { action: `update access for ${root.alias}`, projectId: project.id })
    } finally {
      setBusy(false)
    }
  }

  const removeRoot = async (root: ProjectRoot) => {
    if (busy) return
    setBusy(true)
    try {
      const updated = await requireProjectClient(project.id).call('projects.roots.apply', rootRemoveApplyParams(project, root.id))
      set({ projects: getState().projects.map((item) => (item.id === updated.id ? updated : item)) })
      toast(`Removed ${root.alias} from ${project.name}`)
    } catch (e) {
      toastProblem(e, { action: `remove ${root.alias}`, projectId: project.id })
    } finally {
      setBusy(false)
    }
  }

  const confirmDeleteProject = async () => {
    if (removing) return
    setRemoving(true)
    try {
      await removeProject(project.id)
      setConfirmRemove(false)
      toast(`Removed ${project.name}`)
    } catch (e) {
      toastProblem(e, { action: 'remove the project', projectId: project.id })
    } finally {
      setRemoving(false)
    }
  }

  const header = (
    <div
      key="header"
      testId={`project-accordion-${project.id}`}
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      aria-label={`${project.name}, ${shownPath}`}
      onClick={onToggle}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggle() }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 14,
        paddingBottom: 14,
        cursor: 'pointer',
        hover: { backgroundColor: raisedFill(g, t.hover, true) },
        focusVisible: focusVisibleOutline(c.focus, true),
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 32,
          height: 32,
          borderRadius: 8,
          flexShrink: 0,
          backgroundColor: ink(t, 0.05),
        }}
      >
        <Icon source={group ? N.folders : N.folder} size={16} color={t.textSecondary} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{project.name}</Label>
          {badges.map((badge) => (
            <Badge key={badge.key} variant={badge.variant} size="sm">{badge.label}</Badge>
          ))}
        </div>
        <Label color={t.textSecondary} size={12} lineHeight={16} font={FONT_MONO} truncate>{shownPath}</Label>
      </div>
      <Chevron open={expanded} size={14} color={t.textSecondary} />
    </div>
  )

  const globalCoord = settings?.orchestration ?? null
  const effectiveCoord = effectiveCoordinatorSettings(globalCoord, project.coordinator)
  const coordOverrides = project.coordinator ?? null
  const hasCoordOverrides = !!coordOverrides && Object.keys(coordOverrides).length > 0
  const coordCount = coordOverrides ? Object.values(coordOverrides).filter((v) => v !== undefined && v !== null).length : 0

  return <>
    <AccordionCard id={`project:${project.id}`} expanded={expanded} header={header}>
      <Subheading key="sub-general" label="General" />
      <NameRow key="name" project={project} />
      <Row
        key="path"
        title="Main folder"
        description={<Label color={t.textSecondary} size={12.5} lineHeight={18} font={FONT_MONO} truncate>{shownPath}</Label>}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {local && (
            <Button size="sm" variant="ghost" testId={`project-reveal-${project.id}`} onClick={() => revealQuietly(project.path)}>
              {osLabels().reveal}
            </Button>
          )}
          {rootsSupported && (
            <Button size="sm" variant="ghost" testId={`project-locate-${project.id}`} onClick={() => showDialog({ kind: 'folders', projectId: project.id })}>
              Locate…
            </Button>
          )}
        </div>
      </Row>
      {spaces.length > 1 && (
        <Row key="space" title="Space" description="Organizes this project in the sidebar.">
          <Select
            label="Space"
            testId={`project-space-${project.id}`}
            value={project.space_id ?? spaces.find((s) => s.is_default)?.id ?? spaces[0]!.id}
            onChange={(spaceId) => {
              const target = spaces.find((s) => s.id === spaceId)
              if (target) void moveProjectToSpace(project, target)
            }}
            options={spaces.map((space) => ({ value: space.id, label: space.name }))}
          />
        </Row>
      )}
      <TaskPrefixRow key="task-prefix" project={project} busy={busy} onSave={(task_prefix) => updateProjectField({ task_prefix }, 'update the task prefix')} />

      <Subheading key="sub-repos" label="Repositories and folders" />
      {group && (
        <Row
          key="group-repos"
          title="Group repositories"
          description={
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', minWidth: 0, paddingTop: 2 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, width: '100%' }}>
                <Label color={t.textSecondary} size={13} lineHeight={19} style={{ flexGrow: 1, minWidth: 0 }}>
                  {`${members.length} ${members.length === 1 ? 'repository' : 'repositories'} in this group folder.`}
                </Label>
                <Button
                  size="sm"
                  variant="secondary"
                  testId={`project-manage-repos-${project.id}`}
                  onClick={() => showDialog({ kind: 'repositories', projectId: project.id })}
                >
                  Manage repositories…
                </Button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
                {members.map((member, idx) => (
                  <div
                    key={member.path}
                    testId={`project-member-${project.id}-${member.path}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 7,
                      paddingBottom: 7,
                      borderRadius: 8,
                      backgroundColor: ink(t, 0.03),
                    }}
                  >
                    <Icon source={member.status !== 'ok' ? N.alert : N.repo} size={14} color={member.status !== 'ok' ? t.warning : t.textSecondary} />
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, minWidth: 0 }}>
                      <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{member.name}</Label>
                      {idx === 0 && <Badge variant="info" size="sm">{GROUP_COPY.primary}</Badge>}
                      {member.status !== 'ok' && <Badge variant="warning" size="sm">Missing</Badge>}
                    </div>
                    <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate>{member.path}</Label>
                  </div>
                ))}
              </div>
              {(project.worktree_copy?.length ?? 0) > 0 && (
                <Label color={t.textTertiary} size={12} lineHeight={17}>
                  {`Copied into worktrees: ${project.worktree_copy!.join(', ')}`}
                </Label>
              )}
            </div>
          }
        />
      )}

      {rootsSupported && (
        <Row
          key="extra-folders"
          searchId="project-folders" title="Extra folders and projects"
          description={
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', minWidth: 0, paddingTop: 2 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, width: '100%' }}>
                <Label color={t.textSecondary} size={13} lineHeight={19} style={{ flexGrow: 1, minWidth: 0 }}>
                  {roots.length > 0
                    ? 'Threads in this project can access these extra repositories and folders on the same machine.'
                    : 'Attach other repositories or folders on this machine to work across multiple repos in one project.'}
                </Label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <Button size="sm" variant="secondary" icon={N.plus} testId={`project-add-folders-${project.id}`} onClick={() => void addExtraFolders()}>
                    Add folders…
                  </Button>
                  <Button size="sm" variant="ghost" testId={`project-manage-folders-${project.id}`} onClick={() => showDialog({ kind: 'folders', projectId: project.id })}>
                    Manage…
                  </Button>
                </div>
              </div>
              {roots.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
                  {roots.map((root) => (
                    <div
                      key={root.id}
                      testId={`project-root-${project.id}-${root.alias}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        paddingLeft: 10,
                        paddingRight: 6,
                        paddingTop: 7,
                        paddingBottom: 7,
                        borderRadius: 8,
                        backgroundColor: ink(t, 0.03),
                      }}
                    >
                      <Icon
                        source={root.status === 'missing' ? N.alert : root.is_git ? N.repo : N.folder}
                        size={14}
                        color={root.status === 'missing' ? t.warning : t.textSecondary}
                      />
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{root.alias}</Label>
                          {root.status === 'missing' && <Badge variant="warning" size="sm">Missing</Badge>}
                        </div>
                        <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate>
                          {local ? tildify(root.path, homedir()) : root.path}
                        </Label>
                      </div>
                      <Select
                        compact
                        label={`Access for ${root.alias}`}
                        testId={`project-root-access-${project.id}-${root.alias}`}
                        value={root.access ?? 'read_only'}
                        disabled={busy}
                        onChange={(value) => void changeRootAccess(root, value as RootAccess)}
                        options={ROOT_ACCESS_OPTIONS}
                      />
                      <IconButton
                        size="sm"
                        icon={N.x}
                        label={`Remove ${root.alias}`}
                        testId={`project-root-remove-${project.id}-${root.alias}`}
                        disabled={busy}
                        onClick={() => void removeRoot(root)}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          }
        />
      )}

      <Subheading key="sub-worktrees" label="Worktrees and context" />
      <Row
        key="worktree-default"
        searchId="project-worktree-default" title="Use a worktree for new threads"
        description="Override the global worktree default for new threads in this project."
      >
        <Select
          label="Use a worktree for new threads"
          testId={`project-worktree-default-${project.id}`}
          disabled={busy}
          value={worktreeDefaultChoice(project.worktrees_default)}
          onChange={(value) => void updateProjectField({ worktrees_default: worktreeDefaultValue(value as WorktreeDefaultChoice) }, 'update the worktree setting')}
          options={[
            { value: 'inherit', label: `Use global (${settings?.worktrees_default ? 'On' : 'Off'})` },
            { value: 'on', label: 'Always' },
            { value: 'off', label: 'Never' },
          ]}
        />
      </Row>
      <Row
        key="worktree-seed"
        searchId="project-worktree-seed" title="Seed worktree dependencies"
        description="New worktrees start with installed dependencies when lockfiles match exactly."
      >
        <Switch
          aria-label="Seed worktree dependencies"
          testId={`project-worktree-seed-${project.id}`}
          disabled={busy}
          checked={project.worktree_seed ?? true}
          onCheckedChange={(worktree_seed) => void updateProjectField({ worktree_seed }, 'update worktree seeding')}
        />
      </Row>
      <Row
        key="brief-all"
        searchId="project-brief-all-threads" title="Include brief and notes in all threads"
        description="Start every new thread in this project with its brief and an index of its notes."
      >
        <Switch
          aria-label="Include brief and notes in all threads"
          testId={`project-brief-all-${project.id}`}
          disabled={busy}
          checked={!!project.brief_in_all_threads}
          onCheckedChange={(brief_in_all_threads) => void updateProjectField({ brief_in_all_threads }, 'update project brief setting')}
        />
      </Row>
      {hasOmp && (
        <OmpProfileRow key="omp-profile" projectId={project.id} value={ompProfile} onSave={changeOmpProfile} />
      )}

      <Subheading key="sub-settle" label="When a thread settles" />
      {settings?.older_after !== undefined && (
        <Row
          key="auto-settle"
          searchId="project-auto-settle" title="Auto-settle inactive threads"
          description="Threads in this project with no new turn settle into the Settled group. Pinned, working, waiting and unread threads stay active."
        >
          <Select
            label="Auto-settle inactive threads"
            testId={`projects-older-after-${project.id}`}
            value={cleanup.older_after ?? 'inherit'}
            onChange={changeOlderAfter}
            options={[{ value: 'inherit', label: 'Use the global default' }, ...OLDER_AFTER_CHOICES]}
          />
        </Row>
      )}
      <Row
        key="settle-after"
        title="Settle threads"
        description="A thread settles when you archive it, or after it sits idle this long. Finishing a turn never settles it."
      >
        <Select
          label="Settle threads"
          testId={`projects-settle-after-${project.id}`}
          value={cleanup.settle_after ?? 'never'}
          onChange={(value) => updateCleanup({ settle_after: value as SettleAfter })}
          options={SETTLE_CHOICES}
        />
      </Row>
      <Row
        key="stop-on-settle"
        title="Stop what a thread started when it settles"
        description="Dev servers and other processes its agent or terminals left running."
      >
        <Switch
          aria-label="Stop what a thread started when it settles"
          testId={`projects-stop-on-settle-${project.id}`}
          checked={!!cleanup.stop_on_settle}
          onCheckedChange={(stop_on_settle) => updateCleanup({ stop_on_settle })}
        />
      </Row>
      <Row
        key="clean-on-settle"
        searchId="clean-on-settle" title="Clean build output when it settles"
        description="Removes the build folders below from the thread’s worktree. Source, tracked files and files in use stay."
      >
        <Switch
          aria-label="Clean build output when it settles"
          testId={`projects-clean-on-settle-${project.id}`}
          checked={!!cleanup.clean_on_settle}
          onCheckedChange={(clean_on_settle) => updateCleanup({ clean_on_settle })}
        />
      </Row>
      <Row
        key="clean-on-archive"
        title="Clean build output when archiving"
        description="Removes the build folders below from the thread’s worktree. Source, tracked files and files in use stay."
      >
        <Switch
          aria-label="Clean build output when archiving"
          testId={`projects-clean-on-archive-${project.id}`}
          checked={!!cleanup.clean_on_archive}
          onCheckedChange={(clean_on_archive) => updateCleanup({ clean_on_archive })}
        />
      </Row>
      <FolderRow
        key={`folders-${project.id}`}
        projectId={project.id}
        cleanup={cleanup}
        onSave={(names) => updateCleanup({ build_output_folders: names.join(',') === DEFAULT_BUILD_OUTPUT_FOLDERS.join(',') ? [] : names })}
      />

      <Subheading key="sub-worktrees-list" label="Worktrees" />
      <ProjectWorktrees key={`worktrees-${project.id}`} projectId={project.id} />

      <Subheading
        key="sub-coordinator"
        label="Coordinator overrides"
        accessory={
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {hasCoordOverrides && (
              <Badge variant="info" size="sm">{`${coordCount} custom`}</Badge>
            )}
            <Button size="sm" variant="ghost" testId={`project-coord-toggle-${project.id}`} onClick={() => setCoordOpen((v) => !v)}>
              {coordOpen ? 'Hide' : 'Configure'}
            </Button>
          </div>
        }
      />
      {coordOpen && (
        <Row key="coord-autonomy" title={COORD_COPY.autonomy} description="Override how freely this project’s Coordinator acts before asking.">
          <Select
            label={COORD_COPY.autonomy}
            testId={`project-coord-autonomy-${project.id}`}
            disabled={busy}
            value={coordOverrides?.lead_autonomy ?? 'inherit'}
            onChange={(value) => {
              const next = value === 'inherit'
                ? withOverrideField(coordOverrides, 'lead_autonomy', null)
                : withOverrideField(coordOverrides, 'lead_autonomy', value as LeadAutonomy)
              void updateProjectField({ coordinator: next }, 'update Coordinator autonomy')
            }}
            options={[
              { value: 'inherit', label: `Use global (${AUTONOMY_OPTIONS.find((o) => o.value === effectiveCoord.lead_autonomy)?.label ?? ''})` },
              ...AUTONOMY_OPTIONS.map((o) => ({ value: o.value, label: o.label })),
            ]}
          />
        </Row>
      )}
      {coordOpen && (
        <Row key="coord-workspace" title={COORD_COPY.workspace} description="Where this project’s Coordinator children edit when not specified.">
          <Select
            label={COORD_COPY.workspace}
            testId={`project-coord-workspace-${project.id}`}
            disabled={busy}
            value={coordOverrides?.lead_workspace ?? 'inherit'}
            onChange={(value) => {
              const next = value === 'inherit'
                ? withOverrideField(coordOverrides, 'lead_workspace', null)
                : withOverrideField(coordOverrides, 'lead_workspace', value as typeof effectiveCoord.lead_workspace)
              void updateProjectField({ coordinator: next }, 'update Coordinator workspace')
            }}
            options={[
              { value: 'inherit', label: `Use global (${WORKSPACE_OPTIONS.find((o) => o.value === effectiveCoord.lead_workspace)?.label ?? ''})` },
              ...WORKSPACE_OPTIONS.map((o) => ({ value: o.value, label: o.label })),
            ]}
          />
        </Row>
      )}
      {coordOpen && (
        <Row key="coord-children" title="Active agents per Coordinator" description="Maximum agents this project’s Coordinator may run at once (1 to 16).">
          <NumberField
            label="Active agents per Coordinator"
            testId={`project-coord-children-${project.id}`}
            unit="agents"
            min={1}
            max={16}
            disabled={busy}
            value={coordOverrides?.lead_max_children ?? effectiveCoord.lead_max_children}
            onCommit={(value) => {
              const next: CoordinatorOverrides = { ...(coordOverrides ?? {}), lead_max_children: value }
              void updateProjectField({ coordinator: next }, 'update Coordinator agent limit')
            }}
          />
        </Row>
      )}
      {coordOpen && (
        <Row key="coord-rotation" title={ROTATION_COPY.settingTitle} description={ROTATION_COPY.settingDetail}>
          <Select
            compact
            label={ROTATION_COPY.settingTitle}
            testId={`project-coord-rotation-${project.id}`}
            disabled={busy}
            value={typeof coordOverrides?.rotation_budget_tokens === 'number' ? String(coordOverrides.rotation_budget_tokens) : 'default'}
            options={[...rotationBudgetChoices(coordOverrides?.rotation_budget_tokens), { value: 'default', label: ROTATION_COPY.useDefault }]}
            onChange={(value) => {
              const next = withOverrideField(coordOverrides, 'rotation_budget_tokens', value === 'default' ? null : Number(value))
              void updateProjectField({ coordinator: next }, 'update context refresh budget')
            }}
          />
        </Row>
      )}
      {coordOpen && (
        <Row key="coord-push" title={COORD_COPY.push} description={COORD_COPY.pushDetail}>
          <Switch
            aria-label={COORD_COPY.push}
            testId={`project-coord-push-${project.id}`}
            disabled={busy}
            checked={effectiveCoord.lead_push_without_asking}
            onCheckedChange={(checked) => {
              const next = withOverrideField(coordOverrides, 'lead_push_without_asking', checked)
              void updateProjectField({ coordinator: next }, 'update Coordinator push setting')
            }}
          />
        </Row>
      )}
      {coordOpen && hasCoordOverrides && (
        <Row key="coord-reset" title="Reset Coordinator overrides" description="Return this project to the global Coordinator defaults.">
          <Button
            size="sm"
            variant="ghost"
            testId={`project-coord-reset-${project.id}`}
            disabled={busy}
            onClick={() => void updateProjectField({ coordinator: null }, 'reset Coordinator overrides')}
          >
            Reset overrides
          </Button>
        </Row>
      )}

      <div
        key="footer"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 12,
          paddingBottom: 12,
          backgroundColor: ink(t, 0.015),
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {canProvision(project.id) && (
            <Button size="sm" variant="ghost" testId={`project-provision-${project.id}`} onClick={() => showDialog({ kind: 'provision', projectId: project.id })}>
              {PROVISION_COPY.menu}
            </Button>
          )}
        </div>
        <Button size="sm" variant="ghost" danger testId={`project-remove-${project.id}`} onClick={() => setConfirmRemove(true)}>
          Remove project
        </Button>
      </div>
    </AccordionCard>

    <AlertDialog open={confirmRemove} onOpenChange={(open) => { if (!open && !removing) setConfirmRemove(false) }} width={420} testId={`project-remove-dialog-${project.id}`}>
      <AlertDialogHeader>
        <AlertDialogTitle>{`Remove “${project.name}” from Koko?`}</AlertDialogTitle>
        <AlertDialogDescription>Removes this project from Koko. Files on disk are never deleted.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId={`project-remove-cancel-${project.id}`}>Cancel</AlertDialogClose>
        <Button variant="destructive" busy={removing} testId={`project-remove-confirm-${project.id}`} onClick={() => void confirmDeleteProject()}>
          Remove project
        </Button>
      </AlertDialogFooter>
    </AlertDialog>
  </>
}

function NameRow({ project }: { project: Project }) {
  const [draft, setDraft] = useState(project.name)
  const [adopted, setAdopted] = useState(project.name)
  if (project.name !== adopted) {
    setAdopted(project.name)
    setDraft(project.name)
  }
  const save = () => {
    const trimmed = draft.trim()
    if (!trimmed) { setDraft(project.name); return }
    if (trimmed === project.name) return
    void renameProject(project.id, trimmed).catch((e) => {
      setDraft(project.name)
      toastProblem(e, { action: 'rename the project', projectId: project.id })
    })
  }
  return (
    <Row title="Project name" description="Display name shown in the sidebar and thread headers.">
      <TextField
        label="Project name"
        testId={`project-name-${project.id}`}
        width={220}
        value={draft}
        onChange={setDraft}
        onBlur={save}
        onSubmit={save}
      />
    </Row>
  )
}

function TaskPrefixRow({ project, busy, onSave }: { project: Project; busy: boolean; onSave: (prefix: string) => Promise<void> }) {
  const t = useTheme()
  const current = project.task_prefix ?? ''
  const [draft, setDraft] = useState(current)
  const [adopted, setAdopted] = useState(current)
  const [error, setError] = useState('')
  if (current !== adopted) {
    setAdopted(current)
    setDraft(current)
    setError('')
  }
  const save = () => {
    const trimmed = draft.trim()
    if (!trimmed || trimmed.toUpperCase() === current) {
      setDraft(current)
      setError('')
      return
    }
    const result = validateTaskPrefix(trimmed)
    if (!result.ok) {
      setError(result.message)
      return
    }
    setError('')
    setDraft(result.value)
    void onSave(result.value)
  }
  return (
    <Row
      title="Task prefix"
      description={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <Label color={t.textSecondary} size={13} lineHeight={19}>Prefix for new task keys (2 to 5 letters). Existing task keys stay unchanged.</Label>
          {error && <Label color={t.red} size={12} lineHeight={17}>{error}</Label>}
        </div>
      }
    >
      <TextField
        label="Task prefix"
        testId={`project-task-prefix-${project.id}`}
        mono
        width={104}
        disabled={busy}
        invalid={!!error}
        placeholder="e.g. WEB"
        value={draft}
        onChange={(value) => { setDraft(value.toUpperCase()); setError('') }}
        onBlur={save}
        onSubmit={save}
      />
    </Row>
  )
}

function OmpProfileRow({ projectId, value, onSave }: { projectId: string; value?: string; onSave: (value: string) => void }) {
  const [naming, setNaming] = useState(false)
  const [draft, setDraft] = useState(value ?? '')
  const mode = naming || (value && value !== 'default') ? 'named' : value === 'default' ? 'default' : 'inherit'
  return (
    <Row title="OMP profile" description="Profile used by Oh My Pi in this project and its worktrees.">
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
        <Select
          label="OMP profile"
          testId={`project-omp-profile-${projectId}`}
          value={mode}
          options={[
            { value: 'inherit', label: 'Use global default' },
            { value: 'default', label: 'OMP default' },
            { value: 'named', label: 'Named profile' },
          ]}
          onChange={(next) => {
            setNaming(next === 'named')
            if (next !== 'named') onSave(next === 'inherit' ? '' : 'default')
          }}
        />
        {mode === 'named' && (
          <TextField
            label="Profile name"
            testId={`project-omp-profile-name-${projectId}`}
            width={180}
            value={draft}
            onChange={setDraft}
            placeholder="Profile name"
            onBlur={() => { if (draft.trim() && draft.trim() !== value) onSave(draft.trim()) }}
            onSubmit={() => { if (draft.trim()) onSave(draft.trim()) }}
          />
        )}
      </div>
    </Row>
  )
}

function FolderRow({ projectId, cleanup, onSave }: { projectId: string; cleanup: ThreadCleanupSettings; onSave: (names: string[]) => void }) {
  const [draft, setDraft] = useState(folderText(cleanup))
  const save = () => {
    const names = parseFolders(draft)
    if (names.length === 0) { setDraft(folderText(cleanup)); return }
    setDraft(names.join(', '))
    if (names.join(', ') !== folderText(cleanup)) onSave(names)
  }
  const t = useTheme()
  return (
    <Row
      title="Build output folders"
      description={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', minWidth: 0 }}>
          <Label color={t.textSecondary} size={14} lineHeight={21.7}>Only folders git ignores are removed.</Label>
          <TextField label="Build output folders" testId={`projects-folders-${projectId}`} width="100%" value={draft} onChange={setDraft} onBlur={save} onSubmit={save} />
        </div>
      }
    />
  )
}

function ProjectWorktrees({ projectId }: { projectId: string }) {
  const list = useResource('cleanup.worktrees', { project_id: projectId })
  const worktrees = list.data?.worktrees ?? []
  const spoken = projectWorktreesSpoken({ loaded: !!list.data, loading: list.loading, failed: !!list.error, count: worktrees.length })
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
      <div testId={`project-worktrees-announcer-${projectId}`} role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {list.error
        ? <Row title={WORKTREES_FAILED_TITLE} description={WORKTREES_FAILED_BODY} />
        : !list.data
          ? <SkeletonRows testId={`project-worktrees-loading-${projectId}`} label="Reading worktrees" rows={[{ titleWidth: 176, descWidth: 248, control: 'button' }]} />
          : worktrees.length === 0
            ? <Row title={WORKTREES_EMPTY_TITLE} description={WORKTREES_EMPTY_BODY} />
            : worktrees.map((worktree, index) => (
              <div key={worktree.path} style={index > 0 ? { borderTopWidth: 1, borderColor: 'rgba(128, 128, 128, 0.14)' } : undefined}>
                <WorktreeRow worktree={worktree} />
              </div>
            ))}
    </div>
  )
}

function WorktreeRow({ worktree }: { worktree: CleanupWorktree }) {
  const t = useTheme()
  const [usage, setUsage] = useState<CleanupWorktreeUsage | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<CleanupWorktreeCleanResult | null>(null)
  useEffect(() => {
    let live = true
    void getClient()?.call('cleanup.worktree.usage', { path: worktree.path }).then(
      (next) => { if (live) setUsage(next) },
      () => { if (live) setFailed(true) },
    )
    return () => { live = false }
  }, [worktree.path])
  const clean = async () => {
    const client = getClient()
    if (!client) return
    setBusy(true)
    try {
      const next = await client.call('cleanup.worktree.clean', { path: worktree.path })
      setResult(next)
      setUsage(next.usage)
    } catch (e) {
      toastProblem(e, { action: 'clean the build output' })
    } finally {
      setBusy(false)
    }
  }
  const title = worktree.thread_title ?? folderName(worktree.path)
  const settled = worktree.settled === 'archived' ? 'Archived' : worktree.settled === 'idle' ? 'Settled' : null
  const branch = [worktree.branch ?? 'Detached', settled].filter(Boolean).join(' · ')
  const skipped = result?.skipped ?? []
  const keptLines = skipped.slice(0, 3).map((skip) => `Kept ${skip.path}: ${skipWhy(skip)}.`)
  if (skipped.length > 3) keptLines.push(`Kept ${skipped.length - 3} more folders.`)
  const freedLine = result
    ? (result.freed_bytes > 0
      ? `Freed ${formatBytes(result.freed_bytes)}.`
      : result.removed.length
        ? 'Removed, but the disk gained no space: other links still hold the files.'
        : 'Nothing to remove.')
    : null
  const spoken = worktreeCleanSpoken({ title, busy, freedLine, keptLines, snapshotNote: !!(result?.snapshots_may_hold && result.freed_bytes > 0) })
  return <>
    <div testId={`worktree-clean-announcer-${folderName(worktree.path)}`} role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Row
      title={title}
      description={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, width: '100%' }}>
          <Label color={t.textSecondary} size={13} lineHeight={20} truncate>{branch}</Label>
          {freedLine && <Label color={t.text} size={13} lineHeight={20} style={TABULAR}>{freedLine}</Label>}
          {keptLines.map((line) => <Label key={line} color={t.textTertiary} size={12} lineHeight={18} truncate>{line}</Label>)}
          {result?.snapshots_may_hold && result.freed_bytes > 0 && <Label color={t.textTertiary} size={12} lineHeight={18}>Time Machine snapshots can hold some of it until they expire.</Label>}
        </div>
      }
    >
      <div testId={`worktree-usage-${folderName(worktree.path)}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
        <Label color={t.textSecondary} size={13} lineHeight={20} style={TABULAR}>{usage ? formatBytes(usage.total_bytes) : failed ? 'Size unknown' : 'Measuring…'}</Label>
        {usage && usage.build_output_bytes > 0 && <Label color={t.textTertiary} size={12} lineHeight={18} style={TABULAR}>{`${formatBytes(usage.build_output_bytes)} build output`}</Label>}
      </div>
      <Button size="sm" testId={`worktree-clean-${folderName(worktree.path)}`} busy={busy} disabled={!usage || usage.build_output_bytes === 0} onClick={() => void clean()}>
        Clean build output
      </Button>
    </Row>
  </>
}

/** Why a folder stayed, to follow "Kept <folder>: ". */
export function skipWhy(skip: { reason: string; detail?: string }): string {
  switch (skip.reason) {
    case 'in_use': return `in use by ${skip.detail ?? 'a running process'}`
    case 'tracked': return 'git tracks files in it'
    case 'not_ignored': return 'git doesn’t ignore it'
    case 'unchecked': return 'Koko couldn’t check which files are open'
    default: return 'removing it failed'
  }
}
