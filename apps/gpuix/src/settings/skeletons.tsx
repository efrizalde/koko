// Shared loading skeletons and tab-gating helpers for Settings screens.
// Keeps every loading placeholder aligned inside the 680 px content column,
// composited through `settingsCardStyle` and glass-safe ink so dark mode,
// light mode, and whole-window glass stay consistent, with a 150 ms delayed
// opacity fade so fast local reads never flash.
import type { PaintTransformProps } from '@gpuix/native/host'
import type { StyleDesc } from '@gpuix/react'
import type { ConnectionStatus } from '../../../../packages/koko-client/src/client.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import type { AgentPage } from './agentPages.ts'
import type { ProjectPage } from './projectPages.ts'
import { PageBlock } from './controls.tsx'
import type { SettingsTabId } from './sections.ts'

/** Tabs that require the daemon `settings.get` document before rendering. */
export const TABS_REQUIRING_SETTINGS: ReadonlySet<SettingsTabId> = new Set([
  'general',
  'notifications',
  'agents',
  'projects',
  'computer',
  'browser',
  'background',
])

export function tabRequiresSettings(tab: SettingsTabId): boolean {
  return TABS_REQUIRING_SETTINGS.has(tab)
}

export type SettingsContentState = 'content' | 'error' | 'offline' | 'loading'

export function settingsContentState({
  tab,
  hasSettings,
  hasReadError,
  connectionStatus,
}: {
  tab: SettingsTabId
  hasSettings: boolean
  hasReadError: boolean
  connectionStatus: ConnectionStatus
}): SettingsContentState {
  if (!tabRequiresSettings(tab)) return 'content'
  if (hasSettings) return 'content'
  if (hasReadError) return 'error'
  if (connectionStatus === 'failed' || connectionStatus === 'closed') return 'offline'
  return 'loading'
}

/** Paint-only 150 ms delayed fade-in so fast local answers never flash skeletons. */
export const SKELETON_FADE: PaintTransformProps | undefined = PATCHED_NATIVE
  ? {
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      transition: {
        delay: 0.15,
        duration: DURATION.quick,
        ease: [...EASE.out] as [number, number, number, number],
      },
    }
  : undefined

export function SkeletonBar({
  width = '100%',
  height = 14,
  radius = 6,
  still = false,
  style,
}: {
  width?: number | `${number}%`
  height?: number
  radius?: number
  still?: boolean
  style?: StyleDesc
}) {
  // Cap at the column left beside a row action, so a fixed width bar
  // shrinks at narrow sizes instead of running under the button.
  return <Skeleton width={width} height={height} radius={radius} still={still || REDUCED_MOTION} style={{ maxWidth: '100%', ...style }} />
}

/**
 * Compact inline placeholder. Pass `announce` only when no surrounding
 * `*Spoken` live region already announces the loading state.
 */
export function InlineSkeleton({
  width,
  height = 13,
  radius = 5,
  label,
  padY = 4,
  announce = false,
}: {
  width: number | `${number}%`
  height?: number
  radius?: number
  label: string
  padY?: number
  announce?: boolean
}) {
  return (
    <div
      role={announce ? 'status' : undefined}
      aria-busy="true"
      aria-label={announce ? label : undefined}
      paintTransform={SKELETON_FADE}
      style={{ display: 'flex', alignItems: 'center', minWidth: 0, maxWidth: '100%', paddingTop: padY, paddingBottom: padY }}
    >
      <SkeletonBar width={width} height={height} radius={radius} />
    </div>
  )
}

export type SkeletonControl = 'switch' | 'select' | 'button' | 'segmented' | 'value' | 'none'

export interface SkeletonRowSpec {
  titleWidth: number | `${number}%`
  descWidth?: number | `${number}%`
  desc2Width?: number | `${number}%`
  lead?: number
  leadRadius?: number
  control?: SkeletonControl
}

function ControlSilhouette({ control = 'none' }: { control?: SkeletonControl }) {
  switch (control) {
    case 'switch':
      return <SkeletonBar width={34} height={20} radius={10} />
    case 'select':
      return <SkeletonBar width={144} height={28} radius={8} />
    case 'button':
      return <SkeletonBar width={84} height={28} radius={8} />
    case 'segmented':
      return <SkeletonBar width={132} height={28} radius={8} />
    case 'value':
      return <SkeletonBar width={64} height={14} radius={6} />
    case 'none':
      return null
  }
}

export function SkeletonRow({
  titleWidth,
  descWidth,
  desc2Width,
  lead,
  leadRadius = 8,
  control = 'none',
  divider = false,
}: SkeletonRowSpec & { divider?: boolean }) {
  const t = useTheme()
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 20,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 16,
        paddingBottom: 16,
        borderTopWidth: divider ? 1 : 0,
        borderColor: t.v('--app-settings-card-border'),
      }}
    >
      {lead && (
        <div style={{ display: 'flex', flexShrink: 0, marginRight: -8 }}>
          <SkeletonBar width={lead} height={lead} radius={leadRadius} />
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <SkeletonBar width={titleWidth} height={14} radius={5} />
        {descWidth !== undefined && <SkeletonBar width={descWidth} height={12} radius={5} />}
        {desc2Width !== undefined && <SkeletonBar width={desc2Width} height={12} radius={5} />}
      </div>
      {control !== 'none' && (
        <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
          <ControlSilhouette control={control} />
        </div>
      )}
    </div>
  )
}

export function SkeletonRows({
  rows,
  label,
  testId,
  announce = false,
}: {
  rows: readonly SkeletonRowSpec[]
  label: string
  testId?: string
  announce?: boolean
}) {
  return (
    <div
      testId={testId}
      role={announce ? 'status' : undefined}
      aria-busy="true"
      aria-label={announce ? label : undefined}
      paintTransform={SKELETON_FADE}
      style={{ display: 'flex', flexDirection: 'column' }}
    >
      {rows.map((spec, index) => (
        <SkeletonRow key={index} {...spec} divider={index > 0} />
      ))}
    </div>
  )
}

export function SkeletonSection({
  title,
  titleWidth = 112,
  rows,
  label,
  testId,
  blockKey,
  announce = false,
}: {
  title?: string
  titleWidth?: number
  rows: readonly SkeletonRowSpec[]
  label: string
  testId?: string
  blockKey?: string
  announce?: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  return (
    <PageBlock key={blockKey}>
      <div
        testId={testId}
        role={announce ? 'status' : undefined}
        aria-busy="true"
        aria-label={announce ? label : undefined}
        paintTransform={SKELETON_FADE}
        style={{ display: 'flex', flexDirection: 'column', paddingBottom: 30 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', minHeight: 24, marginBottom: 12 }}>
          {title ? (
            <Label color={t.text} size={14} lineHeight={19.6} weight={600} style={{ paddingLeft: 2 }}>
              {title}
            </Label>
          ) : (
            <SkeletonBar width={titleWidth} height={14} radius={5} style={{ marginLeft: 2 }} />
          )}
        </div>
        <div style={{ ...settingsCardStyle(t, g), display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <GlassEdge radius={12} color={g.highlight} />
          {rows.map((spec, index) => (
            <SkeletonRow key={index} {...spec} divider={index > 0} />
          ))}
        </div>
      </div>
    </PageBlock>
  )
}

function BackgroundSkeleton() {
  const t = useTheme()
  const g = useGlass()
  const metrics = ['Agents running', 'Idle, kept warm', 'Shells open', 'Clients connected']
  const rows: SkeletonRowSpec[] = [
    { titleWidth: 168, descWidth: 280, control: 'value' },
    { titleWidth: 148, descWidth: 296, control: 'value' },
    { titleWidth: 184, descWidth: 260, control: 'value' },
    { titleWidth: 140, descWidth: 312, control: 'value' },
  ]
  return (
    <PageBlock key="settings-loading-background">
      <div
        testId="settings-loading-background"
        role="status"
        aria-busy="true"
        aria-label="Loading background activity settings"
        paintTransform={SKELETON_FADE}
        style={{ display: 'flex', flexDirection: 'column', paddingBottom: 30 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', minHeight: 24, marginBottom: 12 }}>
          <Label color={t.text} size={14} lineHeight={19.6} weight={600} style={{ paddingLeft: 2 }}>
            Background
          </Label>
        </div>
        <div style={{ ...settingsCardStyle(t, g), display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <GlassEdge radius={12} color={g.highlight} />
          <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 12, paddingRight: 12, paddingTop: 16, paddingBottom: 16, gap: 12 }}>
            <Label color={t.text} size={14} lineHeight={21} weight={500}>Right now</Label>
            <div style={{ display: 'flex' }}>
              {metrics.map((label, index) => (
                <div
                  key={label}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    flexGrow: 1,
                    flexBasis: 0,
                    paddingLeft: index ? 16 : 0,
                    borderLeftWidth: index ? 1 : 0,
                    borderColor: t.border,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', height: 24 }}>
                    <SkeletonBar width={36} height={22} radius={6} />
                  </div>
                  <Label color={t.textSecondary} size={13} lineHeight={19.5}>{label}</Label>
                </div>
              ))}
            </div>
            <SkeletonBar width={280} height={12} radius={5} />
          </div>
          {rows.map((spec, index) => (
            <SkeletonRow key={index} {...spec} divider />
          ))}
        </div>
      </div>
    </PageBlock>
  )
}

function AgentPageSkeleton({ agentPage }: { agentPage: AgentPage }) {
  if (agentPage === 'models') {
    return (
      <>
        <SkeletonSection
          blockKey="settings-loading-omp"
          testId="settings-loading-agents-models"
          title="OMP profiles"
          label="Loading model settings"
          announce
          rows={[{ titleWidth: 112, descWidth: 260, control: 'select' }]}
        />
        <SkeletonSection
          blockKey="settings-loading-image-support"
          title="Image support"
          label="Loading image support settings"
          announce
          rows={[
            { titleWidth: 148, descWidth: 224, control: 'switch' },
            { titleWidth: 128, descWidth: 200, control: 'switch' },
          ]}
        />
      </>
    )
  }
  if (agentPage === 'behavior') {
    return (
      <SkeletonSection
        blockKey="settings-loading-delegation"
        testId="settings-loading-agents-behavior"
        title="Delegation"
        label="Loading delegation settings"
        announce
        rows={[
          { titleWidth: 164, descWidth: 300, control: 'value' },
          { titleWidth: 184, descWidth: 280, control: 'value' },
          { titleWidth: 148, descWidth: 260, control: 'select' },
          { titleWidth: 124, descWidth: 296, control: 'value' },
        ]}
      />
    )
  }
  if (agentPage === 'coordinator') {
    return (
      <SkeletonSection
        blockKey="settings-loading-coordinator"
        testId="settings-loading-agents-coordinator"
        title="Coordinator defaults"
        label="Loading coordinator settings"
        announce
        rows={[
          { titleWidth: 124, descWidth: 260, control: 'select' },
          { titleWidth: 112, descWidth: 284, control: 'select' },
          { titleWidth: 156, descWidth: 248, control: 'switch' },
          { titleWidth: 140, descWidth: 236, control: 'select' },
        ]}
      />
    )
  }
  if (agentPage === 'updates') {
    return (
      <SkeletonSection
        blockKey="settings-loading-updates"
        testId="settings-loading-agents-updates"
        title="Updates"
        label="Loading update settings"
        announce
        rows={[
          { titleWidth: 196, descWidth: 296, control: 'switch' },
          { titleWidth: 220, descWidth: 272, control: 'switch' },
          { titleWidth: 96, descWidth: 248, control: 'button' },
        ]}
      />
    )
  }
  return (
    <SkeletonSection
      blockKey="settings-loading-installed-agents"
      testId="settings-loading-agents"
      title="Installed agents"
      label="Loading installed agents"
      announce
      rows={[
        { lead: 36, leadRadius: 9, titleWidth: 112, descWidth: 210, control: 'switch' },
        { lead: 36, leadRadius: 9, titleWidth: 92, descWidth: 176, control: 'switch' },
        { lead: 36, leadRadius: 9, titleWidth: 124, descWidth: 196, control: 'switch' },
      ]}
    />
  )
}

export function SettingsTabSkeleton({ tab, agentPage = 'agents', projectPage = 'projects' }: { tab: SettingsTabId; agentPage?: AgentPage; projectPage?: ProjectPage }) {
  switch (tab) {
    case 'general':
      return (
        <>
          <SkeletonSection
            blockKey="settings-loading-general-new"
            testId="settings-loading-general"
            title="New threads"
            label="Loading general settings"
            announce
            rows={[
              { titleWidth: 108, descWidth: 232, control: 'select' },
              { titleWidth: 144, descWidth: 292, control: 'select' },
              { titleWidth: 212, descWidth: 272, control: 'switch' },
            ]}
          />
          <SkeletonSection
            blockKey="settings-loading-general-worktrees"
            title="Worktrees"
            label="Loading worktree settings"
            announce
            rows={[
              { titleWidth: 236, descWidth: 312, control: 'switch' },
              { titleWidth: 220, descWidth: 296, control: 'switch' },
            ]}
          />
        </>
      )
    case 'notifications':
      return (
        <>
          <SkeletonSection
            blockKey="settings-loading-notif-agent"
            testId="settings-loading-notifications"
            title="Agent activity"
            label="Loading notification settings"
            announce
            rows={[
              { titleWidth: 168, descWidth: 256, control: 'switch' },
              { titleWidth: 196, descWidth: 280, control: 'switch' },
              { titleWidth: 104, descWidth: 296, control: 'segmented' },
              { titleWidth: 132, descWidth: 244, control: 'switch' },
            ]}
          />
          <SkeletonSection
            blockKey="settings-loading-notif-terminal"
            title="Terminal"
            label="Loading terminal notification settings"
            announce
            rows={[{ titleWidth: 184, descWidth: 296, control: 'switch' }]}
          />
        </>
      )
    case 'agents':
      return <AgentPageSkeleton agentPage={agentPage} />
    case 'projects':
      return projectPage === 'defaults' ? (
        <>
          <SkeletonSection
            blockKey="settings-loading-projects-defaults-worktrees"
            testId="settings-loading-projects"
            title="Worktrees"
            label="Loading global project defaults"
            announce
            rows={[
              { titleWidth: 204, descWidth: 296, control: 'switch' },
              { titleWidth: 236, descWidth: 268, control: 'switch' },
              { titleWidth: 216, descWidth: 288, control: 'switch' },
            ]}
          />
          <SkeletonSection
            blockKey="settings-loading-projects-defaults-threads"
            title="Settling and archiving"
            label="Loading thread defaults"
            rows={[
              { titleWidth: 184, descWidth: 296, control: 'select' },
              { titleWidth: 156, descWidth: 268, control: 'select' },
            ]}
          />
        </>
      ) : (
        <SkeletonSection
          blockKey="settings-loading-projects-list"
          testId="settings-loading-projects"
          title="Projects"
          label="Loading project settings"
          announce
          rows={[
            { titleWidth: 148, descWidth: 264, control: 'none' },
            { titleWidth: 168, descWidth: 248, control: 'none' },
            { titleWidth: 132, descWidth: 220, control: 'none' },
          ]}
        />
      )
    case 'computer':
      return (
        <>
          <SkeletonSection
            blockKey="settings-loading-computer-access"
            testId="settings-loading-computer"
            title="Access"
            label="Loading computer use settings"
            announce
            rows={[
              { titleWidth: 212, descWidth: 312, control: 'switch' },
              { titleWidth: 168, descWidth: 296, control: 'select' },
              { titleWidth: 156, descWidth: 280, control: 'switch' },
              { titleWidth: 148, descWidth: 300, control: 'none' },
            ]}
          />
          <SkeletonSection
            blockKey="settings-loading-computer-setup"
            title="Setup"
            label="Loading computer use setup"
            announce
            rows={[
              { titleWidth: 84, descWidth: 260, control: 'select' },
              { titleWidth: 120, descWidth: 290, control: 'button' },
            ]}
          />
        </>
      )
    case 'browser':
      return (
        <>
          <SkeletonSection
            blockKey="settings-loading-browser-access"
            testId="settings-loading-browser"
            title="Access"
            label="Loading browser use settings"
            announce
            rows={[
              { titleWidth: 172, descWidth: 300, control: 'switch' },
              { titleWidth: 64, descWidth: 280, control: 'button' },
              { titleWidth: 148, descWidth: 300, control: 'none' },
            ]}
          />
          <SkeletonSection
            blockKey="settings-loading-browser-sites"
            title="Sites"
            label="Loading browser site settings"
            rows={[
              { titleWidth: 196, descWidth: 280, control: 'none' },
              { titleWidth: 104, descWidth: 260, control: 'none' },
            ]}
          />
        </>
      )
    case 'background':
      return <BackgroundSkeleton />
    default:
      return (
        <SkeletonSection
          blockKey="settings-loading-default"
          testId="settings-loading"
          titleWidth={112}
          label="Loading settings"
          announce
          rows={[
            { titleWidth: 148, descWidth: 280, control: 'switch' },
            { titleWidth: 168, descWidth: 256, control: 'select' },
          ]}
        />
      )
  }
}
