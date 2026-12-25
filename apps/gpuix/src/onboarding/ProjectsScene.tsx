// Step 2 of 4 (Projects & Workflow): centered, bounded workspace combining past chat discovery/import
// on the left with core coding defaults on the right (default permission mode, Git worktrees, default
// code editor, and commit/PR writing style). Starting an import runs in the background immediately.
import { useGpuixRequired, useWindowSize } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { WritingStyle } from '../../../../packages/koko-client/src/types.ts'
import { defaultEditor, installedEditors, setDefaultEditor } from '../dock/editors.ts'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Select } from '../kit/Select.tsx'
import { Switch } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { latestSettings, refreshSettings, updateSettings, useSettings } from '../settings/store.ts'
import { useEnvironment } from '../shell/environment.ts'
import { Label, useTheme } from '../ui.tsx'
import { finishFlow, goFrom } from './flow.ts'
import { hostLabel, type ImportMode } from './model.ts'
import { createPress } from './once.ts'
import { PermissionList } from './PermissionList.tsx'
import { chipsFor, countLine, failureLine, MODE_OPTIONS, totalLabel, totals } from './projects.ts'
import { ProjectsChips } from './ProjectsChips.tsx'
import { ProjectsList } from './ProjectsList.tsx'
import { allRows, cancelScan, chooseFolder, isEmptyScan, rescan, setMode, startImport, startScan, useProjects } from './projectsStore.ts'
import { canvasColor, SceneHeading, useScenePrimary } from './sceneKit.tsx'
import { viewSkipped } from './SkippedDialog.tsx'
import { skippedTitle } from './skipped.ts'
import { STEP_FOOTER_H, StepFooter } from './StepFooter.tsx'
import { STEP_BAR_H } from './Welcome.tsx'

const WRITING_STYLES = [
  { value: 'repository', label: 'Repo' },
  { value: 'conventional', label: 'Conventional' },
  { value: 'custom', label: 'Custom' },
] as const

export function ProjectsScene() {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const renderer = useGpuixRequired()
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1440
  const height = size?.height ?? 900

  useEffect(() => { startScan(); void refreshSettings() }, [])

  const { settings } = useSettings()
  const editors = useMemo(() => installedEditors(), [])
  const [editor, setEditor] = useState(() => defaultEditor()?.id ?? '')

  const status = useProjects((s) => s.status)
  const providers = useProjects((s) => s.scan?.providers)
  const found = useProjects((s) => s.scan?.sessions_found ?? 0)
  const scanError = useProjects((s) => s.scanError)
  const env = useEnvironment()
  const host = hostLabel(process.platform, env.local ? null : env.name)
  const empty = useProjects(isEmptyScan)
  const hasRows = useProjects((s) => s.suggested.length + s.others.length > 0)
  const mode = useProjects((s) => s.mode)
  const picked = useProjects((s) => totals(allRows(s), s.selected, s.mode).projects)
  const chats = useProjects((s) => totals(allRows(s), s.selected, s.mode).chats)
  const job = useProjects((s) => s.job)
  const importError = useProjects((s) => s.importError)
  const skipped = useProjects((s) => s.summary.skipped)

  const sceneAt = useRef(Date.now())
  const chips = useMemo(() => chipsFor(providers ?? []), [providers])
  const importing = job !== null
  const failedView = status === 'failed' && !hasRows
  const failure = chips.failed.length > 0 ? failureLine(chips.failed) : ''
  const total = totalLabel({ projects: picked, chats }, mode)

  const choose = () => { void chooseFolder(renderer) }
  const freeChat = () => { cancelScan(); finishFlow('free', null) }
  const press = useRef(createPress(500)).current
  const primary = () => press(() => {
    if (!importing && picked > 0) startImport()
    goFrom('projects', 'style')
  })
  useScenePrimary('projects', primary)

  const stacked = width < 1000
  const padX = 32
  const stageW = Math.min(1080, Math.max(320, width - padX * 2))
  const availH = Math.max(460, height - STEP_BAR_H - STEP_FOOTER_H)
  const centerVertically = !stacked && availH > 640
  const gap = 20
  const rightW = stacked ? stageW : Math.min(420, Math.max(380, Math.round(stageW * 0.40)))
  const leftW = stacked ? stageW : stageW - rightW - gap
  const panelBg = dark ? '#131316' : '#FFFFFF'
  const writingStyle = settings?.source_control?.writing_style ?? 'repository'

  const setWritingStyle = (next: WritingStyle) => {
    const current = latestSettings()?.source_control ?? { writing_style: 'repository' as WritingStyle }
    void updateSettings({ source_control: { ...current, writing_style: next } })
  }

  const primaryLabel = importing
    ? 'Continue'
    : picked > 0
      ? (mode === 'none' ? `Add ${picked} ${picked === 1 ? 'project' : 'projects'} & continue` : `Import ${picked} ${picked === 1 ? 'project' : 'projects'} & continue`)
      : 'Continue without importing'

  const summaryParts = [
    picked > 0 ? `${picked} ${picked === 1 ? 'project' : 'projects'}${total.kind === 'chats' ? ` (${total.chats} ${total.noun})` : ''}` : 'No projects selected',
    settings?.worktrees_default ? 'Worktrees on' : null,
  ].filter(Boolean)

  // Keep countLine imported for tree-shaking symmetry; rows use it inside ProjectsRow.
  void countLine

  return (
    <div
      testId="projects-scene"
      style={{
        position: 'absolute',
        left: 0,
        top: STEP_BAR_H,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: canvasColor(t),
      }}
    >
      {/* Centered bounded stage */}
      <div
        style={{
          flexGrow: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: centerVertically ? 'center' : 'flex-start',
          paddingLeft: padX,
          paddingRight: padX,
          paddingTop: centerVertically ? 0 : 16,
          paddingBottom: centerVertically ? 0 : 16,
          overflowY: 'scroll',
        }}
      >
        <div
          style={{
            width: stageW,
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
            <SceneHeading id="projects" label="Projects and workflow">
              <div style={{ width: '100%', display: 'flex', alignItems: 'flex-start' }}>
                <Label color={t.text} size={24} lineHeight={30} weight={700}>Projects & workflow</Label>
              </div>
            </SceneHeading>
            <Label color={t.textSecondary} size={13.5} lineHeight={19}>
              Import past chats in the background and set your coding defaults.
            </Label>
          </div>

          {/* Main split body: stretched columns so left and right panels share identical height */}
          <div
            style={{
              display: 'flex',
              flexDirection: stacked ? 'column' : 'row',
              alignItems: 'stretch',
              gap,
            }}
          >
            {/* Left column: Framed Projects & Chat History */}
            <div
              style={{
                width: leftW,
                flexGrow: stacked ? 0 : 1,
                minHeight: stacked ? 340 : 0,
                borderRadius: 14,
                backgroundColor: panelBg,
                borderWidth: 1,
                borderColor: t.cardEdge,
                padding: 16,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                overflow: 'hidden',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexShrink: 0 }}>
                <Label color={t.text} size={13.5} lineHeight={18} weight={600}>
                  {found > 0
                    ? `Found ${new Intl.NumberFormat('en').format(found)} past chats`
                    : status === 'scanning' || status === 'idle'
                      ? 'Scanning agent chat history…'
                      : 'Projects'}
                </Label>
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Button testId="projects-choose-folder" variant="secondary" size="sm" icon={N.folder} disabled={importing} onClick={choose}>
                    Choose folder
                  </Button>
                  <Button testId="projects-free-chat" variant="ghost" size="sm" icon={N.newThread} disabled={importing} onClick={freeChat}>
                    Free chat
                  </Button>
                </div>
              </div>

              {!empty && !failedView && chips.chips.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
                  <ProjectsChips data={chips} since={sceneAt.current} />
                  {failure && status !== 'scanning' && (
                    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Label color={t.textSecondary} size={12} lineHeight={16}>{failure}</Label>
                      <Button testId="projects-rescan" variant="ghost" size="sm" onClick={() => rescan()}>Scan again</Button>
                    </div>
                  )}
                </div>
              )}

              {!empty && !failedView && (
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                  <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} style={{ whiteSpace: 'nowrap' }}>History</Label>
                  <Segmented
                    testId="projects-mode"
                    aria-label="Chats to bring in"
                    tone="neutral"
                    busy={importing}
                    options={MODE_OPTIONS}
                    value={mode}
                    onChange={(value) => setMode(value as ImportMode)}
                  />
                  <div style={{ flexGrow: 1 }} />
                  {total.kind === 'chats' && (
                    <div testId="projects-total" style={{ display: 'flex', alignItems: 'center' }}>
                      <Label color={t.text} size={12} lineHeight={16} weight={600} style={{ whiteSpace: 'nowrap' }}>
                        {`${new Intl.NumberFormat('en').format(total.chats)} ${total.noun}`}
                      </Label>
                    </div>
                  )}
                  {total.kind === 'projects-only' && (
                    <Label color={t.textSecondary} size={12} lineHeight={16} style={{ whiteSpace: 'nowrap' }}>Projects only</Label>
                  )}
                </div>
              )}

              {empty || failedView ? (
                <div style={{ flexGrow: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  {empty ? (
                    <Empty testId="projects-empty" style={{ padding: 20 }}>
                      <EmptyHeader>
                        <EmptyMedia variant="icon" icon={N.folder} />
                        <EmptyTitle>No past chats found</EmptyTitle>
                        <EmptyDescription>{`No agent history found on ${host} yet. Pick a folder to work in, or start a free chat.`}</EmptyDescription>
                      </EmptyHeader>
                      <EmptyContent style={{ flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
                        <Button testId="projects-empty-folder" variant="secondary" size="lg" icon={N.folder} onClick={choose}>Choose a folder</Button>
                        <Button testId="projects-empty-free" variant="ghost" size="lg" icon={N.newThread} onClick={freeChat}>Start a free chat</Button>
                      </EmptyContent>
                    </Empty>
                  ) : (
                    <Empty testId="projects-failed" style={{ padding: 20 }}>
                      <EmptyHeader>
                        <EmptyMedia variant="icon" icon={N.alert} />
                        <EmptyTitle>Couldn’t read chat history</EmptyTitle>
                        <EmptyDescription>{scanError ? `${scanError} Or choose a folder to work in.` : 'Scan again, or choose a folder to work in.'}</EmptyDescription>
                      </EmptyHeader>
                      <EmptyContent style={{ flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
                        <Button testId="projects-rescan" variant="secondary" size="lg" onClick={() => rescan()}>Scan again</Button>
                        <Button testId="projects-failed-folder" variant="ghost" size="lg" icon={N.folder} onClick={choose}>Choose a folder</Button>
                      </EmptyContent>
                    </Empty>
                  )}
                </div>
              ) : (
                <div style={{ position: 'relative', flexGrow: 1, minHeight: stacked ? 240 : 180, borderTopWidth: 1, borderColor: t.borderLight }}>
                  <div style={{ position: 'absolute', left: 0, top: 6, right: 0, bottom: 0, display: 'flex', flexDirection: 'column' }}>
                    <ProjectsList rowWidth={Math.max(300, leftW - 40)} />
                  </div>
                </div>
              )}

              {importError && <Label color={t.red} size={12} lineHeight={16}>{importError}</Label>}
              {skipped > 0 && (
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <Label color={t.textSecondary} size={12} lineHeight={16}>{`${skippedTitle(skipped)}.`}</Label>
                  <Button testId="projects-view-skipped" variant="ghost" size="sm" onClick={viewSkipped}>View skipped</Button>
                </div>
              )}
            </div>

            {/* Right column: Permissions & Coding Workflow Defaults */}
            <div style={{ width: rightW, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 14, borderRadius: 14, backgroundColor: panelBg, borderWidth: 1, borderColor: t.cardEdge }}>
                <Label color={t.text} size={13} lineHeight={18} weight={600}>When an agent wants to change something</Label>
                <PermissionList column={rightW - 30} />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14, borderRadius: 14, backgroundColor: panelBg, borderWidth: 1, borderColor: t.cardEdge }}>
                <Label color={t.text} size={13} lineHeight={18} weight={600}>Coding workflow</Label>

                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
                    <Label color={t.text} size={13} lineHeight={18} weight={500}>Use a worktree for new threads</Label>
                    <Label color={t.textSecondary} size={11.5} lineHeight={16}>Each thread gets its own branch and folder.</Label>
                  </div>
                  <Switch
                    testId="onboarding-worktrees"
                    aria-label="Use a worktree for new threads"
                    checked={settings?.worktrees_default ?? false}
                    onCheckedChange={(worktrees_default) => void updateSettings({ worktrees_default })}
                  />
                </div>

                {editors.length > 0 && (
                  <>
                    <div style={{ height: 1, backgroundColor: t.borderLight }} />
                    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                      <Label color={t.text} size={13} lineHeight={18} weight={500}>Open files in</Label>
                      <Select
                        label="Open files in"
                        testId="onboarding-editor"
                        value={editor}
                        onValueChange={(value) => { setDefaultEditor(value); setEditor(value) }}
                        options={editors.map((e) => ({ value: e.id, label: e.name }))}
                      />
                    </div>
                  </>
                )}

                <div style={{ height: 1, backgroundColor: t.borderLight }} />
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ whiteSpace: 'nowrap' }}>Commit & PR style</Label>
                  <Segmented
                    testId="onboarding-writing-style"
                    aria-label="Commit and pull request writing style"
                    size="sm"
                    options={WRITING_STYLES}
                    value={writingStyle}
                    onChange={(value) => setWritingStyle(value as WritingStyle)}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <StepFooter
        backLabel="Agents"
        onBack={() => goFrom('projects', 'agents')}
        summary={summaryParts.join(' · ')}
        primaryLabel={primaryLabel}
        primaryTestId="projects-primary"
        onPrimary={primary}
      />
    </div>
  )
}
