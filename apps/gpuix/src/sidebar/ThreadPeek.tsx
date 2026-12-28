// Anchored right-side peek popover for sidebar thread rows.
// Opens after a short hover dwell (or immediately when keyboard-focused, or
// skipping delay when gliding across adjacent rows) and shows the full
// unwrapped title, full turn recap, project, branch, machine, draft and tags
// without causing any layout shift in the sidebar.
import { useEffect, useRef, useState, type RefObject } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import type { Project } from '../../../../packages/koko-client/src/types.ts'
import { PopupLayer, surfaceShadow } from '../composer/Menu.tsx'
import { Icon } from '../icons.tsx'
import { TOOLTIP_SKIP_MS } from '../kit/hoverController.ts'
import { N } from '../nav/glyphs.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { ProjectMark } from './marks.tsx'
import type { CueTone } from './threadRowCue.ts'

const PEEK_DELAY_MS = 360
const PEEK_WIDTH = 248

let lastPeekClosedAt = -Infinity

function toneColor(tone: CueTone | undefined, t: ReturnType<typeof useTheme>): string {
  switch (tone) {
    case 'done':
      return t.link
    case 'warning':
      return t.variant === 'dark' ? 'rgba(255, 210, 48, 0.95)' : '#856014'
    case 'failed':
      return t.red
    default:
      return t.textSecondary
  }
}

function toneIcon(tone: CueTone | undefined): string | null {
  switch (tone) {
    case 'done':
      return N.statusUnread
    case 'warning':
      return N.statusPending
    case 'failed':
      return N.statusFailed
    default:
      return null
  }
}

export function ThreadPeek({
  active,
  instant = false,
  anchorRef,
  title,
  fullStatus,
  statusTone,
  project,
  projectName,
  showProject,
  branch,
  machineName,
  hasDraft,
  compareLabel,
  tags,
  mentionCount,
  testId,
}: {
  /** Hover or keyboard cursor active on the row (false when dragging, renaming, tagging, or menu open). */
  active: boolean
  /** Skip dwell delay (e.g. keyboard focus). */
  instant?: boolean
  /** Anchor element for window-coordinate placement beside the sidebar row. */
  anchorRef?: RefObject<PublicInstance | null>
  title: string
  fullStatus: string | null
  statusTone?: CueTone
  project?: Project | null
  projectName?: string
  showProject: boolean
  branch?: string
  machineName?: string
  hasDraft: boolean
  compareLabel?: string
  tags: readonly string[]
  mentionCount: number
  testId?: string
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [delayedOpen, setDelayedOpen] = useState(false)
  const [skipMotion, setSkipMotion] = useState(false)
  const [present, setPresent] = useState(false)
  const wasOpen = useRef(false)

  useEffect(() => {
    if (!active) {
      if (wasOpen.current) lastPeekClosedAt = performance.now()
      wasOpen.current = false
      setDelayedOpen(false)
      return
    }
    if (instant) {
      wasOpen.current = true
      setSkipMotion(true)
      setDelayedOpen(true)
      return
    }
    const warm = performance.now() - lastPeekClosedAt < TOOLTIP_SKIP_MS
    if (warm) {
      wasOpen.current = true
      setSkipMotion(true)
      setDelayedOpen(true)
      return
    }
    const timer = setTimeout(() => {
      wasOpen.current = true
      setSkipMotion(false)
      setDelayedOpen(true)
    }, PEEK_DELAY_MS)
    return () => clearTimeout(timer)
  }, [active, instant])

  const open = active && (instant || delayedOpen)
  if (open && !present) setPresent(true)
  const leaving = !open && present
  if (!open && !leaving) return null

  const bounds = anchorRef?.current ? renderer?.getElementBounds?.(anchorRef.current.id) : null
  const placement = bounds
    ? { position: { x: Math.round(bounds.x + bounds.width + 8), y: Math.round(bounds.y - 2) }, anchor: 'topLeft' as const }
    : { side: 'right' as const, sideOffset: 8, alignOffset: -4 }

  const statusGlyph = fullStatus ? toneIcon(statusTone) : null
  const hasMeta =
    showProject ||
    !!branch ||
    !!machineName ||
    hasDraft ||
    !!compareLabel ||
    mentionCount > 0 ||
    tags.length > 0

  return (
    <PopupLayer
      testId={testId}
      kind="tooltip"
      still={instant || skipMotion}
      leaving={leaving}
      onLeft={() => setPresent(false)}
      {...placement}
      fit="snap"
      priority={2}
      occlude={false}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        width: PEEK_WIDTH,
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 8,
        paddingBottom: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: t.border,
        backgroundColor: t.popover,
        boxShadow: surfaceShadow(t),
        pointerEvents: 'none',
      }}
    >
      <Label
        color={t.text}
        size={13}
        weight={600}
        lineHeight={18}
        style={{ whiteSpace: 'normal', flexShrink: 1, minWidth: 0 }}
      >
        {title}
      </Label>
      {fullStatus && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {statusGlyph && <Icon source={statusGlyph} size={12} color={toneColor(statusTone, t)} />}
          <Label
            color={toneColor(statusTone, t)}
            size={12}
            weight={statusTone === 'warning' ? 500 : 400}
            lineHeight={16}
            style={{ whiteSpace: 'normal', flexShrink: 1, minWidth: 0 }}
          >
            {fullStatus}
          </Label>
        </div>
      )}
      {hasMeta && (
        <div style={{ height: 1, backgroundColor: ink(t, 0.1), marginTop: 1, marginBottom: 1 }} />
      )}
      {hasMeta && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
          {showProject && (
            <PeekRow label="Project">
              {project && (
                <div style={{ width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <ProjectMark project={project} open={false} sticky />
                </div>
              )}
              <Label color={t.text} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                {projectName ?? project?.name ?? 'Free chat'}
              </Label>
            </PeekRow>
          )}
          {branch && (
            <PeekRow label="Branch">
              <div style={{ width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Icon source={N.worktree} size={12} color={t.textSecondary} />
              </div>
              <Label color={t.text} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                {branch}
              </Label>
            </PeekRow>
          )}
          {machineName && (
            <PeekRow label="Machine">
              <div style={{ width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Icon source={N.server} size={12} color={t.textSecondary} />
              </div>
              <Label color={t.text} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                {machineName}
              </Label>
            </PeekRow>
          )}
          {hasDraft && (
            <PeekRow label="Draft">
              <div style={{ width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Icon source={N.pencil} size={12} color={t.textSecondary} />
              </div>
              <Label color={t.text} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                Unsent reply
              </Label>
            </PeekRow>
          )}
          {compareLabel && (
            <PeekRow label="Run">
              <Label color={t.text} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                {compareLabel}
              </Label>
            </PeekRow>
          )}
          {mentionCount > 0 && (
            <PeekRow label="Mentions">
              <Label color={t.link} size={12} weight={600}>
                {mentionCount === 1 ? '1 unseen mention' : `${mentionCount} unseen mentions`}
              </Label>
            </PeekRow>
          )}
          {tags.length > 0 && (
            <PeekRow label="Tags">
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, flexGrow: 1, minWidth: 0 }}>
                {tags.map((tag) => (
                  <div
                    key={tag}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      height: 16,
                      paddingLeft: 6,
                      paddingRight: 6,
                      borderRadius: 999,
                      backgroundColor: ink(t, 0.08),
                    }}
                  >
                    <Label color={ink(t, 0.78)} size={11} weight={500}>
                      {tag}
                    </Label>
                  </div>
                ))}
              </div>
            </PeekRow>
          )}
        </div>
      )}
    </PopupLayer>
  )
}

function PeekRow({ label, children }: { label: string; children: React.ReactNode }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      <Label color={t.textSecondary} size={11} style={{ width: 54, flexShrink: 0 }}>
        {label}
      </Label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexGrow: 1, minWidth: 0 }}>
        {children}
      </div>
    </div>
  )
}
