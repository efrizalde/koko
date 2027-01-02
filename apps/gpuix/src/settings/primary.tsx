import type { AgentPage } from './agentPages.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { problemSentence } from '../problems/sentence.ts'
import { AntigravitySetup } from './Antigravity.tsx'
import { MuseSetup } from './Muse.tsx'
import { CompactionSection } from './Compaction.tsx'
import { HelperHealthNotice } from './HelperHealth.tsx'
import { InstalledAgents } from './InstalledAgents.tsx'
import { DiagnosticsSection } from './Diagnostics.tsx'
import { daemonUpdateSpoken } from './daemonUpdateSpoken.ts'
import { InlineSkeleton } from './skeletons.tsx'
import { AudioSupportSection, ImageSupportSection } from './ImageSupport.tsx'
import { AcpAgents } from './AcpAgents.tsx'
import { load, save } from '../shell/persist.ts'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { globalNotesHome, setGlobalNotesHome, watchGlobalNotesHome } from '../notes/home.ts'
import { PERMISSION_HINT, PERMISSION_LABEL } from '../shared/lib/format.ts'
import { AUTONOMY_OPTIONS, WORKSPACE_OPTIONS, COORDINATOR_ROLES, COORDINATOR_SETTINGS_COPY as COPY, autonomyHint, effectiveCoordinatorSettings, withGlobalRoleDefault } from '../../../../packages/koko-client/src/coordinatorSettings.ts'
import type { AcpIdleLimit, ArchiveSettledAfter, OlderAfter, PermissionMode, ProviderKind, OrchestrationSettings, RoleDefault, WritingStyle } from '../../../../packages/koko-client/src/types.ts'
import { ARCHIVE_SETTLED_AFTER_CHOICES, OLDER_AFTER_CHOICES, archiveSettledAfter, olderAfter } from '../../../../packages/koko-client/src/older.ts'
import { ACP_IDLE_LIMIT_CHOICES, acpIdleLimit, acpIdleLimitHint } from '../../../../packages/koko-client/src/acpIdleLimit.ts'
import { ROTATION_COPY, rotationBudgetChoices } from '../../../../packages/koko-client/src/rotation.ts'
import { ASK_DEADLINE_DEFAULTS, askDeadlineOptions } from '../../../../packages/koko-client/src/requestCards.ts'
import { getClient, useApp } from '../state.ts'
import { useNav } from '../nav/store.ts'
import { loadProviders } from '../nav/live.ts'
import { providerLabel } from '../sidebar/model.ts'
import { Label, ink, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { N } from '../nav/glyphs.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { PageBlock, Row, Section, Select } from './controls.tsx'
import { customizedProp } from './customized.ts'
import { Button } from '../kit/Button.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Switch } from '../kit/Switch.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { setAppearance, useAppearance } from './appearance.ts'
import { useResource } from './resource.ts'
import { defaultEditor, installedEditors, setDefaultEditor } from '../dock/editors.ts'
import { setWrapLines, useWrapLines } from '../dock/filePrefs.ts'
import { osLabels } from '../platform/os.ts'
import { shortcutLabel } from '../platform/keys.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'

export function General() {
  const { settings: s, saving } = useSettings()
  const providers = useNav((s) => s.providers)
  const notesHome = useSyncExternalStore(watchGlobalNotesHome, globalNotesHome)
  const [ask, setAsk] = useState(() => load('koko.askBeforeClose', true))
  if (!s) return null
  return <>
    <Section id="general-new-threads" title="New threads">
      <Row searchId="default-agent" title="Default agent" description="Used when you start a thread from a project." shared="default_provider"><Select label="Default agent" testId="settings-default-agent" value={s.default_provider} onChange={(value) => void updateSettings({ default_provider: value as ProviderKind })} options={[...selectableProviders(providers, s.default_provider).filter((p) => p.kind !== 'acp' || s.default_provider === 'acp').map((p) => ({ value: p.kind, label: p.display_name, disabled: !p.available, mark: p.kind })), ...(providers.some((p) => p.kind === s.default_provider) ? [] : [{ value: s.default_provider, label: providerLabel(s.default_provider), mark: s.default_provider }])]} /></Row>
      <Row searchId="default-permissions" title="Default permissions" customized={customizedProp(s.default_permission_mode, 'supervised' as PermissionMode, (default_permission_mode) => void updateSettings({ default_permission_mode }), saving)} description={PERMISSION_HINT[s.default_permission_mode]} shared="default_permission_mode"><Select label="Default permissions" testId="settings-permissions" value={s.default_permission_mode} onChange={(value) => void updateSettings({ default_permission_mode: value as PermissionMode })} options={Object.entries(PERMISSION_LABEL).map(([value, label]) => ({ value, label }))} /></Row>
      <Row searchId="worktree-default" title="Use a worktree for new threads" customized={customizedProp(s.worktrees_default, false, (worktrees_default) => void updateSettings({ worktrees_default }), saving)} description="Each thread gets its own branch and folder. Projects can override this." shared="worktrees_default"><Switch aria-label="Use a worktree for new threads" testId="settings-worktrees" checked={s.worktrees_default} onCheckedChange={(worktrees_default) => void updateSettings({ worktrees_default })} /></Row>
    </Section>
    <Section id="general-worktrees" title="Worktrees"><Row searchId="fetch-base-branch" title="Fetch the base branch for new worktrees" customized={customizedProp(s.fetch_base_branch ?? true, true, (fetch_base_branch) => void updateSettings({ fetch_base_branch }), saving)} description="A new worktree starts from the newest remote commit when the local base branch is only behind it. A slow or unreachable remote never blocks a chat." shared="fetch_base_branch"><Switch aria-label="Fetch the base branch for new worktrees" testId="settings-fetch-base" checked={s.fetch_base_branch ?? true} onCheckedChange={(fetch_base_branch) => void updateSettings({ fetch_base_branch })} /></Row><Row searchId="archived-worktree-cleanup" title="Remove eligible archived worktrees" customized={customizedProp(s.automatic_worktree_cleanup ?? false, false, (automatic_worktree_cleanup) => void updateSettings({ automatic_worktree_cleanup }), saving)} description="Automatically remove clean, merged worktrees after archiving. Keeps branches and conversation history; continuing restores the folder." shared="automatic_worktree_cleanup"><Switch aria-label="Remove eligible archived worktrees" testId="settings-cleanup" checked={s.automatic_worktree_cleanup ?? false} onCheckedChange={(automatic_worktree_cleanup) => void updateSettings({ automatic_worktree_cleanup })} /></Row></Section>
    <Section id="general-threads" title="Threads">
      <Row searchId="generate-titles" title="Generate thread titles" customized={customizedProp(s.generate_titles, true, (generate_titles) => void updateSettings({ generate_titles }), saving)} description="Names the thread from its first message using the agent." shared="generate_titles"><Switch aria-label="Generate thread titles" testId="settings-titles" checked={s.generate_titles} onCheckedChange={(generate_titles) => void updateSettings({ generate_titles })} /></Row>
      <Row searchId="title-agent" title="Title agent" customized={customizedProp(s.title_provider ?? null, null, (title_provider) => void updateSettings({ title_provider }), saving)} description="Generates thread titles and recaps first; the thread's own agent covers when it cannot." shared="title_provider"><Select label="Title agent" testId="settings-title-agent" value={s.title_provider ?? ''} onChange={(value) => void updateSettings({ title_provider: value ? (value as ProviderKind) : null })} options={[{ value: '', label: "Thread's agent" }, ...selectableProviders(providers, s.title_provider).filter((p) => p.kind !== 'acp').map((p) => ({ value: p.kind, label: p.display_name, mark: p.kind }))]} /></Row>
      <HelperHealthNotice />
      <Row title="Stop silent agents" description={acpIdleLimitHint(acpIdleLimit(s))} shared="acp_idle_limit"><Select label="Stop silent agents" testId="settings-acp-idle-limit" value={acpIdleLimit(s)} onChange={(value) => void updateSettings({ acp_idle_limit: value as AcpIdleLimit })} options={[...ACP_IDLE_LIMIT_CHOICES]} /></Row>
      {s.older_after !== undefined && <Row searchId="auto-settle" title="Auto-settle inactive threads" description="Threads without a new turn settle into the Settled group. Pinned, working, waiting and unread threads stay active." shared="older_after"><Select label="Auto-settle inactive threads" testId="settings-older-after" value={olderAfter(s)} onChange={(value) => void updateSettings({ older_after: value as OlderAfter })} options={[...OLDER_AFTER_CHOICES]} /></Row>}
      {s.archive_settled_after !== undefined && <Row searchId="archive-settled" title="Archive settled threads" description="Settled threads archive after this long. Snoozed, failed and schedule threads stay settled. Archived threads can be brought back." shared="archive_settled_after"><Select label="Archive settled threads" testId="settings-archive-settled-after" value={archiveSettledAfter(s)} onChange={(value) => void updateSettings({ archive_settled_after: value as ArchiveSettledAfter })} options={[...ARCHIVE_SETTLED_AFTER_CHOICES]} /></Row>}
      <Row searchId="tell-agents" title="Tell agents about Koko" customized={customizedProp(s.tell_agents_about_koko ?? true, true, (tell_agents_about_koko) => void updateSettings({ tell_agents_about_koko }), saving)} description="Adds a short guide to new agent sessions: how to show images, link notes and tasks, and reach other threads." shared="tell_agents_about_koko"><Switch aria-label="Tell agents about Koko" checked={s.tell_agents_about_koko ?? true} onCheckedChange={(tell_agents_about_koko) => void updateSettings({ tell_agents_about_koko })} /></Row>
      <Row searchId="ask-before-closing" title="Ask before closing while threads work" customized={customizedProp(ask, true, (value) => { save('koko.askBeforeClose', value); setAsk(value) })} description="Agents keep going after the window closes. The prompt lists them and offers to stop them."><Switch testId="settings-close-confirmation" aria-label="Ask before closing while threads work" checked={ask} onCheckedChange={value => { save('koko.askBeforeClose', value); setAsk(value) }} /></Row>
    </Section>
    <SourceControlSection />
    <FilesSection />
    <Section id="notes" title="Notes"><Row title="Global notes" description={`Notes that belong to no project. Shared keeps one set ${osLabels().onThisComputer} for every environment window. Switching never moves or deletes a note.`}><Select label="Global notes" testId="settings-global-notes" value={notesHome} onChange={(value) => setGlobalNotesHome(value as 'shared' | 'separate')} options={[{ value: 'shared', label: 'Shared across environments' }, { value: 'separate', label: 'Separate per environment' }]} /></Row></Section>
    <PreviewFolders />
  </>
}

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

/** The most custom style text the daemon carries into a generation prompt. */
const CUSTOM_WRITING_STYLE_MAX = 2000

/**
 * How generated commit messages and pull request text are written. Wording
 * only: the required format still applies, and text typed by hand is never
 * rewritten. The custom instructions save as they are typed and survive
 * style switches; Reset returns to repository conventions and keeps them.
 */
function SourceControlSection() {
  const { settings: s } = useSettings()
  const [draft, setDraft] = useState<string | null>(null)
  const pending = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const save = (patch: { writing_style?: WritingStyle; custom_writing_style?: string }) => {
    const current = latestSettings()?.source_control ?? { writing_style: 'repository' as WritingStyle }
    void updateSettings({ source_control: { ...current, ...patch } })
  }
  const flush = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (pending.current !== null) { save({ custom_writing_style: pending.current }); pending.current = null }
  }
  // Leaving Settings mid-typing still saves the last keystrokes.
  useEffect(() => flush, [])
  if (!s) return null
  const style = s.source_control?.writing_style ?? 'repository'
  const custom = draft ?? s.source_control?.custom_writing_style ?? ''
  return <Section id="source-control" title="Source control">
    <Row title="Writing style" description={WRITING_STYLE_HINT[style]} shared="source_control">
      {style !== 'repository' && <Button testId="settings-writing-style-reset" size="sm" variant="ghost" label="Reset writing style to repository conventions" onClick={() => save({ writing_style: 'repository' })}>Reset</Button>}
      <Select label="Writing style" testId="settings-writing-style" value={style} onChange={(value) => { flush(); save({ writing_style: value as WritingStyle }) }} options={[...WRITING_STYLE_OPTIONS]} />
    </Row>
    {style === 'custom' && <Row title="Custom instructions" description="Saved automatically and kept when you switch styles. Wording only: the required format still applies." status={custom.length > CUSTOM_WRITING_STYLE_MAX - 200 ? `${custom.length} of ${CUSTOM_WRITING_STYLE_MAX} characters` : undefined}>
      <TextArea label="Custom writing style instructions" testId="settings-writing-style-custom" width={320} minRows={3} maxRows={6} placeholder="e.g. Sentence case, no prefixes, explain the why in two short sentences." value={custom} onChange={(value) => {
        const bounded = [...value].slice(0, CUSTOM_WRITING_STYLE_MAX).join('')
        setDraft(bounded)
        pending.current = bounded
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(flush, 600)
      }} onBlur={flush} />
    </Row>}
  </Section>
}

/** File tabs (ADE-60/61): the editor "Open in" and ⌘⇧O use, and whether long lines wrap. Both are kept on this Mac. */
function FilesSection() {
  const editors = installedEditors()
  const [editor, setEditor] = useState(() => defaultEditor()?.id ?? '')
  const wrap = useWrapLines()
  return <Section id="files" title="Files">
    <Row title="Open files in" description={editors.length ? `The editor File actions › Open in and ${shortcutLabel('⌘⇧O')} use. Picking another editor there makes it the default.` : 'No code editor was found in Applications. Install one to open files from their tabs.'}>
      {editors.length > 0 && <Select label="Open files in" testId="settings-file-editor" value={editor} onChange={(value) => { setDefaultEditor(value); setEditor(value) }} options={editors.map((candidate) => ({ value: candidate.id, label: candidate.name }))} />}
    </Row>
    <Row searchId="wrap-lines" title="Wrap lines" description="Long lines in file tabs wrap at the tab's width. Off, they scroll sideways."><Switch aria-label="Wrap lines" testId="settings-file-wrap" checked={wrap} onCheckedChange={setWrapLines} /></Row>
  </Section>
}

/** Folders outside a project that the user allowed Preview to serve files from (`PreviewFoldersRow`). */
function PreviewFolders() {
  const t = useTheme()
  const { settings } = useSettings()
  const folders = settings?.preview_allowed_folders ?? []
  return <Section id="preview" title="Preview"><Row title="Allowed folders" description={folders.length > 0 ? 'Pages in these folders can open in Preview. Files inside your projects never need this.' : 'None yet. Koko asks the first time a page outside your projects opens in Preview.'}>{folders.length > 0 && <div testId="preview-folders" style={{ display: 'flex', flexDirection: 'column', gap: 4, width: 320, maxWidth: '100%' }}>{folders.map((folder, index) => <div key={folder} testId={`preview-folder-${index}`} style={{ display: 'flex', alignItems: 'center', gap: 4, height: 28, paddingLeft: 10, paddingRight: 4, borderRadius: 6, backgroundColor: t.v('--color-background-elevated-secondary') }}><Label color={ink(t, 0.85)} size={11} lineHeight={16} font={FONT_MONO} truncate style={{ flexGrow: 1 }}>{startTruncate(folder)}</Label><Button testId={`preview-folder-remove-${index}`} size="sm" variant="ghost" label={`Remove ${folder}`} onClick={() => void updateSettings({ preview_allowed_folders: folders.filter((p) => p !== folder) })}>Remove</Button></div>)}</div>}</Row></Section>
}

/** The desktop truncates the start of a path (`dir="rtl"`), so the folder's own name stays visible. */
const startTruncate = (path: string, max = 34) => path.length > max ? `…${path.slice(path.length - max + 1)}` : path

export function Agents({ page }: { page: AgentPage }) {
  const { settings: s, saving } = useSettings()
  if (!s) return null
  if (page === 'agents') return <ProviderList />
  if (page === 'models') return <>
    <OmpProfiles />
    <ImageSupportSection />
    <AudioSupportSection />
  </>
  if (page === 'updates') return <>
    <Section id="agent-updates" title="Updates">
      <Row searchId="harness-updates" title="Update harnesses automatically" customized={customizedProp(s.auto_update_harnesses, false, (auto_update_harnesses) => void updateSettings({ auto_update_harnesses }), saving)} description="Check daily on this machine. Install when the agent's turns and background work are finished." shared="auto_update_harnesses"><Switch aria-label="Update harnesses automatically" testId="settings-harness-updates" checked={s.auto_update_harnesses} onCheckedChange={(auto_update_harnesses) => void updateSettings({ auto_update_harnesses })} /></Row>
      <Row searchId="harness-version-notice" title="Show when a harness has a new version" customized={customizedProp(s.check_harness_versions ?? true, true, (check_harness_versions) => void updateSettings({ check_harness_versions }), saving)} description="Ask each harness's release feed once a day. Nothing about you is sent." shared="check_harness_versions"><Switch aria-label="Show when a harness has a new version" testId="settings-harness-versions" checked={s.check_harness_versions ?? true} onCheckedChange={(check_harness_versions) => void updateSettings({ check_harness_versions })} /></Row>
      <Row title="" description="Uses each CLI's updater or its existing Homebrew package. Custom binaries and version-managed installations stay under your control." />
      {!activeEnvironment().local && <Row title="Update the daemon automatically" customized={customizedProp(s.auto_update_daemon, false, (auto_update_daemon) => void updateSettings({ auto_update_daemon }), saving)} description="Check the release feed daily on this machine. Install and restart when nothing is running." shared="auto_update_daemon"><Switch aria-label="Update the daemon automatically" checked={s.auto_update_daemon} onCheckedChange={(auto_update_daemon) => void updateSettings({ auto_update_daemon })} /></Row>}
      <DaemonUpdateRow />
    </Section>
    <DiagnosticsSection />
  </>

  const current = s.orchestration
  const effective = effectiveCoordinatorSettings(current, null)
  const change = (patch: Partial<OrchestrationSettings>) => void updateSettings({ orchestration: { ...latestSettings()!.orchestration, ...patch } })
  if (page === 'behavior') return <>
    <Section id="delegation" title="Delegation">
      <Row title="Active agents per thread" description="At this limit, the thread waits for an agent to finish before delegating again." shared="orchestration"><NumberField label="Active agents per thread" testId="settings-max-agents" unit="agents" min={1} max={16} value={current.max_active_children} onCommit={(max_active_children) => change({ max_active_children })} /></Row>
      <Row title="Active agents per Coordinator" description="Maximum number of agents a project’s Coordinator can run at once."><NumberField label="Active agents per Coordinator" unit="agents" min={1} max={16} value={current.lead_max_children} onCommit={(lead_max_children) => change({ lead_max_children })} /></Row>
      <Row title={ROTATION_COPY.settingTitle} description={ROTATION_COPY.settingDetail} shared="orchestration"><Select label={ROTATION_COPY.settingTitle} testId="settings-rotation-budget" compact value={String(effective.rotation_budget_tokens)} options={rotationBudgetChoices(effective.rotation_budget_tokens)} onChange={(v) => change({ rotation_budget_tokens: Number(v) })} /></Row>
      <Row title="Delegation depth" description="At level 1, only the main thread can delegate. Each extra level lets its agents delegate again."><NumberField label="Delegation depth" unit="levels" min={1} max={4} value={current.max_depth} onCommit={(max_depth) => change({ max_depth })} /></Row>
    </Section>
    <CompactionSection />
    <AskDeadlineSection />
  </>
  return <>
    <Section id="coordinator-defaults" title={COPY.defaultsSection}>
      <Row title={COPY.autonomy} description={autonomyHint(effective.lead_autonomy)}><Select label={COPY.autonomy} value={effective.lead_autonomy} options={AUTONOMY_OPTIONS} onChange={(v) => change({ lead_autonomy: v as OrchestrationSettings['lead_autonomy'] })} /></Row>
      <Row title={COPY.workspace} description="Where the Coordinator's agents edit when it doesn't choose. An own worktree keeps parallel work apart."><Select label={COPY.workspace} value={effective.lead_workspace} options={WORKSPACE_OPTIONS} onChange={(v) => change({ lead_workspace: v as OrchestrationSettings['lead_workspace'] })} /></Row>
      <Row title={COPY.push} description={COPY.pushDetail}><Switch aria-label={COPY.push} checked={effective.lead_push_without_asking} onCheckedChange={(lead_push_without_asking) => change({ lead_push_without_asking })} /></Row>
      <Row title={COPY.models} description="When the Coordinator delegates without choosing a model. Each project can override these in its Project tab." />
      {COORDINATOR_ROLES.map(({ role, label }) => <RoleRow key={role} label={label} value={current.role_defaults?.[role]} onChange={(value) => void updateSettings({ orchestration: withGlobalRoleDefault(latestSettings()!.orchestration, role, value) })} />)}
    </Section>
    <CoordinatorMcpTools />
  </>
}

function ProviderList() {
  const { settings: s } = useSettings()
  const providers = useNav((s) => s.providers)
  // One check covers the page: the added agents below read again after it.
  const [checks, setChecks] = useState(0)
  if (!s) return null
  return <>
    {/* Cursor is Grok Build now. Chats that began on it keep its sign-in in Accounts. */}
    <InstalledAgents providers={providers.filter((p) => p.kind !== 'acp' && p.kind !== 'cursor')} customBinary={(kind) => !!s.providers[kind]?.binary} onRefresh={() => setChecks((n) => n + 1)} />
    <AcpAgents checks={checks} />
    <AntigravitySetup />
    <MuseSetup />
  </>
}

/** Questions with a deadline (`koko_ask_user`): whether agents may set one, and the longest wait. Never on approvals. */
export function AskDeadlineSection() {
  const { settings: s } = useSettings()
  if (!s) return null
  const deadlines = s.ask_deadlines ?? ASK_DEADLINE_DEFAULTS
  return (
    <Section id="questions" title="Questions">
      <Row title="Let agents answer for you after a deadline" description="An agent may set a default and a wait. Koko shows the countdown and picks the default when it ends. Off, questions wait for you." shared="ask_deadlines"><Switch aria-label="Let agents answer for you after a deadline" testId="settings-ask-deadlines" checked={deadlines.enabled} onCheckedChange={(enabled) => void updateSettings({ ask_deadlines: { ...(latestSettings()!.ask_deadlines ?? ASK_DEADLINE_DEFAULTS), enabled } })} /></Row>
      <Row title="Longest wait an agent can set" description="Shorter requests keep their own time."><Select label="Longest wait an agent can set" testId="settings-ask-deadline-max" value={String(deadlines.max_seconds)} disabled={!deadlines.enabled} options={askDeadlineOptions(deadlines.max_seconds)} onChange={(value) => void updateSettings({ ask_deadlines: { ...(latestSettings()!.ask_deadlines ?? ASK_DEADLINE_DEFAULTS), max_seconds: Number(value) } })} /></Row>
    </Section>
  )
}

function DaemonUpdateRow() {
 const t = useTheme()
 const info = useResource('daemon.info', {})
 const update = useResource('daemon_update.status', {}, !activeEnvironment().local)
 const [busy, setBusy] = useState(false)
 const [error, setError] = useState('')
 const status = update.data
 const act = async () => {setBusy(true);setError('');try {await getClient()!.call(status?.status === 'available' ? 'daemon_update.run' : 'daemon_update.check', {});update.refresh()} catch(e) {setError(problemSentence(e, { action: 'update the daemon' }))} finally {setBusy(false)}}
 return <><div testId="daemon-update-announcer" role="status" aria-live="polite" aria-label={daemonUpdateSpoken({ local: activeEnvironment().local, busy, error, loading: update.loading, status: status ?? null })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} /><Row title="kokod" description={activeEnvironment().local ? 'Bundled with the app and updated with it.' : info.data ? `${info.data.hostname} · ${info.data.os} ${info.data.arch}` : info.loading ? <InlineSkeleton width={160} height={13} label="Loading daemon host" /> : '-'}><div style={{display:'flex',flexDirection:'column',alignItems:'flex-end',gap:8}}><div style={{display:'flex',alignItems:'center',gap:12}}>{info.data ? <Label color={t.textSecondary} size={14}>{info.data.version}</Label> : info.loading ? <InlineSkeleton width={64} height={14} padY={3} label="Loading daemon version" /> : <Label color={t.textSecondary} size={14}>-</Label>}{!activeEnvironment().local && <Button testId="settings-daemon-check" disabled={busy} onClick={()=>void act()}>{busy?'Checking…':status?.status==='available'&&status.latest_version?`Update to ${status.latest_version}`:'Check for updates'}</Button>}</div>{error&&<Label color={t.red} size={12}>{error}</Label>}</div></Row></>
}

function RoleRow({ label, value, onChange }: { label: string; value?: RoleDefault; onChange: (value: RoleDefault | null) => void }) {
  const listed = useNav((s) => s.providers)
  const providers = selectableProviders(listed, value?.provider?.kind).filter((p) => p.kind !== 'acp' || value?.provider?.kind === 'acp')
  const chosen = providers.find((p) => p.kind === value?.provider?.kind)
  return <Row title={label}><div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><Select label={`${label} agent`} value={value?.provider?.kind ?? ''} onChange={(kind) => onChange(kind ? { provider: { kind: kind as ProviderKind, instance: 'default' } } : null)} options={[{ value: '', label: COPY.sameAsCoordinator }, ...providers.filter((p) => p.available).map((p) => ({ value: p.kind, label: p.display_name, mark: p.kind }))]} />{chosen && <Select label={`${label} model`} value={value?.model ?? ''} onChange={(model) => onChange({ ...value, model: model || null })} options={[{ value: '', label: 'Default model' }, ...(chosen.models ?? []).map((m) => ({ value: m.id, label: m.display_name || m.id }))]} />}{chosen?.supported_efforts?.length ? <Select label={`${label} effort`} value={value?.effort ?? ''} onChange={(effort) => onChange({ ...value, effort: effort || null })} options={[{ value: '', label: 'Default effort' }, ...chosen.supported_efforts.map((value) => ({ value, label: value }))]} /> : null}</div></Row>
}

function ProfileField({ value, onSave, inherit }: { value?: string; onSave: (value: string) => void; inherit: string }) {
  const [naming, setNaming] = useState(false)
  const [draft, setDraft] = useState(value ?? '')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><Select label="OMP profile source" value={naming || (value && value !== 'default') ? 'named' : value === 'default' ? 'default' : 'inherit'} options={[{ value: 'inherit', label: inherit }, { value: 'default', label: 'OMP default' }, { value: 'named', label: 'Named profile' }]} onChange={(mode) => { setNaming(mode === 'named'); if (mode !== 'named') onSave(mode === 'inherit' ? '' : 'default') }} />{(naming || (value && value !== 'default')) && <TextField label="Profile name" value={draft} onChange={setDraft} placeholder="Profile name" onBlur={() => { if (draft.trim() && draft.trim() !== value) onSave(draft.trim()) }} onSubmit={() => { if (draft.trim()) onSave(draft.trim()) }} />}</div>
}

function OmpProfiles() {
  const t = useTheme()
  const { settings: s } = useSettings()
  const projects = useApp((s) => s.projects)
  const [project, setProject] = useState(projects[0]?.path ?? '')
  const [expanded, setExpanded] = useState(false)
  if (!s) return null
  const omp = s.providers.omp ?? { env: {} }
  const save = (value: string, project?: string) => {
    const settings = latestSettings()!
    const current = settings.providers.omp ?? { env: {} }
    const next = { ...current, env: { ...current.env }, project_profiles: { ...current.project_profiles } }
    if (project) { if (value) next.project_profiles[project] = value; else delete next.project_profiles[project] }
    else { if (value) next.env.OMP_PROFILE = value; else delete next.env.OMP_PROFILE }
    void updateSettings({ providers: { ...settings.providers, omp: next } })
  }
  return <Section id="omp-profiles" title="OMP profiles"><Row title="Default profile" description="New chats use this profile. Existing chats keep theirs."><ProfileField key={`default:${omp.env.OMP_PROFILE}`} value={omp.env.OMP_PROFILE} inherit="Use environment" onSave={(value) => save(value)} /></Row>{projects.length > 0 && <><div testId="omp-project-overrides" tabIndex={0} onClick={()=>setExpanded(!expanded)} onKeyDown={e=>{if(e.key==='enter'||e.key==='space')setExpanded(!expanded)}} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:18}}><Label color={t.text} size={14}>Project overrides</Label><Chevron open={expanded} source={N.chevronDown} turn={180} duration={0.25} size={14} color={t.textSecondary} /></div>{expanded&&<Row title="Project" description="Also applies to this project’s worktrees."><div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><Select label="Choose project" value={project} onChange={setProject} options={projects.map((p) => ({ value: p.path, label: p.name }))} /><ProfileField key={`${project}:${omp.project_profiles?.[project]}`} value={omp.project_profiles?.[project]} inherit="Use default above" onSave={(value) => save(value, project)} /></div></Row>}</>}</Section>
}

export { About } from './About.tsx'

/** Server names come from native configuration; toggles persist a machine-local allowlist. */
export function CoordinatorMcpTools() {
  const { settings: s } = useSettings()
  const projectId = useApp((s) => s.open.thread?.project_id ?? s.draft.projectId)
  const catalog = useResource('providers.list', projectId ? { project_id: projectId } : {})
  const servers = catalog.data?.coordinator_mcp_servers ?? {}
  if (!s || !Object.values(servers).some((names) => names?.length)) return null
  return <CoordinatorMcpToolsView servers={servers} allowed={s.coordinator_mcp_servers ?? {}} onChange={(provider, name, checked) => {
    const current = latestSettings()!.coordinator_mcp_servers ?? {}
    const allowed = current[provider] ?? []
    void updateSettings({ coordinator_mcp_servers: { ...current, [provider]: checked ? [...new Set([...allowed, name])] : allowed.filter((server) => server !== name) } })
  }} />
}

export function CoordinatorMcpToolsView({ servers, allowed, onChange }: { servers: Partial<Record<ProviderKind, string[]>>; allowed: Partial<Record<ProviderKind, string[]>>; onChange: (provider: ProviderKind, name: string, checked: boolean) => void }) {
  if (!Object.values(servers).some((names) => names?.length)) return null
  return <Section id="coordinator-tools" title="Tools the Coordinator may use">
    {Object.entries(servers).map(([provider, names]) => <div key={provider}>
      <Row title={providerLabel(provider as ProviderKind)} />
      {(names ?? []).map((name) => <Row key={name} title={name}><Switch aria-label={name} testId={"settings-coordinator-mcp-" + provider + "-" + name} checked={allowed[provider as ProviderKind]?.includes(name) ?? false} onCheckedChange={(checked) => onChange(provider as ProviderKind, name, checked)} /></Row>)}
    </div>)}
  </Section>
}
