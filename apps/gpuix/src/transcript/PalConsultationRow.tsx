// A Pal's response inside a regular thread: calm quiet-workbench prose at full width (never a chat bubble).
import { memo, useMemo, useState } from 'react'
import type { PalConsultationBlock } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { extractPalMentions } from '../../../../packages/koko-client/src/composerTokens.ts'
import { clockTime } from './clock.ts'
import { BoundedMarkdown } from './markdown.tsx'
import { StreamMarkdown } from './StreamMarkdown.tsx'
import { alpha, cachedMarkdownTheme, Chevron, META, muted, TEXT } from './kit.tsx'
import { CopyAction } from './bubble.tsx'
import { MessageAction } from './MessageAction.tsx'
import { copyText, useRowState } from './store.ts'
import { PalAvatar, PalAvatarView } from '../pals/PalAvatar.tsx'
import { openPalSettings, usePalOnMachine, useMachineConsultations } from '../pals/store.ts'
import { requestInsertPalMention, retryPalConsultation, stopPalConsultations } from '../composer/store.ts'
import { machineOfThreadId, useApp } from '../state.ts'
import { toastProblem } from '../problems/toast.ts'
import { consultationLabel } from '../pals/activityPhrases.ts'
import { useLoaderSecond } from '../MatrixLoader.tsx'
import { useLoopVisibility } from '../native/loop-visibility.ts'
import { elapsedSince } from '../shared/lib/format.ts'
import { Shimmer } from './motion.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { Collapse, SwapOnChange } from '../motion/kit.tsx'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { T } from './glyphs.ts'
import { N } from '../nav/glyphs.ts'
import { clockDuration, Label, useTheme } from '../ui.tsx'
import { FONT_UI } from '../theme.ts'

export { extractPalMentions }

function toolSummaryLabel(count: number): string {
  return count === 1 ? 'Used 1 tool' : `Used ${count} tools`
}

function lastActiveTool(tools: PalConsultationBlock['tools']) {
  for (let i = tools.length - 1; i >= 0; i--) {
    if (!tools[i]!.completed) return tools[i]
  }
  return undefined
}

function Elapsed({ since }: { since: string }) {
  const t = useTheme()
  const loop = useLoopVisibility()
  useLoaderSecond(loop.visible)
  return <Label ref={loop.ref} color={muted(t)} size={META.size} lineHeight={META.lineHeight}>
    {clockDuration(elapsedSince(since, Date.now()))}
  </Label>
}

function statusAnnouncement(name: string, block: PalConsultationBlock, activity: string): string {
  if (block.status === 'running') return `${name}, ${activity}`
  if (block.status === 'failed') return `${name}, could not respond${block.error ? `: ${block.error}` : ''}`
  if (block.status === 'stopped') return `${name}, stopped`
  return `${name}, replied`
}

export const PalConsultationRow = memo(function PalConsultationRow({
  block,
  threadId,
}: {
  block: PalConsultationBlock
  threadId: ThreadId
}) {
  const t = useTheme()
  const controls = useControls()
  const machineId = useApp(s => s.selectedId === threadId ? s.selectedMachineId : machineOfThreadId(threadId))
  const pal = usePalOnMachine(block.palId, machineId)
  const [toolsOpen, setToolsOpen] = useRowState(`pal-tools:${block.consultationId}`, false)
  const [stopping, setStopping] = useState(false)
  const [retrying, setRetrying] = useState(false)

  const displayName = pal?.profile.name || block.palName || 'Pal'
  const isRunning = block.status === 'running'
  const isFailed = block.status === 'failed'
  const isStopped = block.status === 'stopped'
  const isCompleted = block.status === 'completed'
  const activeTool = isRunning ? lastActiveTool(block.tools) : undefined
  const rows = useMachineConsultations(machineId)
  const live = isRunning ? rows.find(row => row.consultation_id === block.consultationId) : undefined
  const liveStatusText = live?.pending_request === 'question' ? 'Waiting for your answer' : live?.pending_request ? 'Needs approval' : live?.queued ? 'Queued' : !activeTool && block.text ? 'Writing a reply' : consultationLabel(activeTool)
  const openDetails = pal && !machineId ? () => openPalSettings(pal.id) : undefined
  const markdownTheme = useMemo(() => cachedMarkdownTheme(t, 'bright'), [t])

  const handleStop = () => {
    if (stopping) return
    setStopping(true)
    void stopPalConsultations(threadId, block.consultationId, machineId)
      .catch((error) => toastProblem(error, { action: `stop ${displayName}` }))
      .finally(() => setStopping(false))
  }

  const handleRetry = () => {
    if (retrying) return
    setRetrying(true)
    void retryPalConsultation(threadId, block.consultationId, machineId)
      .catch((error) => toastProblem(error, { action: `retry ${displayName}` }))
      .finally(() => setRetrying(false))
  }

  const handleReply = () => {
    requestInsertPalMention(threadId, { id: block.palId, name: displayName }, block.consultationId)
  }

  return (
    <div
      testId={`pal-consultation:${block.consultationId}`}
      role="article"
      aria-label={statusAnnouncement(displayName, block, liveStatusText)}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        paddingTop: 10,
        paddingBottom: 14,
        borderLeftWidth: 2,
        borderColor: isFailed
          ? alpha(t.red, 0.55)
          : isRunning
            ? alpha(controls.accent, 0.65)
            : alpha(t.border, 0.85),
        paddingLeft: 12,
        minWidth: 0,
      }}
    >
      {/* Header row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <div
          role={openDetails ? 'button' : undefined}
          tabIndex={openDetails ? 0 : undefined}
          aria-label={openDetails ? `Open ${displayName} details` : `${displayName} avatar`}
          testId={`pal-consultation-avatar:${block.consultationId}`}
          onClick={openDetails}
          onKeyDown={openDetails ? (e: { key?: string; preventDefault?: () => void }) => {
            const k = e.key?.toLowerCase()
            if (k === 'enter' || k === 'space' || e.key === ' ') { e.preventDefault?.(); openDetails() }
          } : undefined}
          style={{ display: 'flex', alignItems: 'center', flexShrink: 0, cursor: openDetails ? 'pointer' : 'default' }}
        >
          {pal ? (
            <PalAvatar pal={pal} machineId={machineId} size={isRunning ? 16 : 22} ring={isRunning ? 'working' : undefined} />
          ) : (
            <PalAvatarView
              avatar={block.palAvatar ?? null}
              name={displayName}
              seed={block.palId}
              hue={block.palHue}
              size={isRunning ? 16 : 22} ring={isRunning ? 'working' : undefined}
            />
          )}
        </div>

        <Label
          color={t.text}
          size={TEXT.size}
          lineHeight={18}
          weight={600}
          truncate
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {displayName}
        </Label>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            height: 18,
            paddingLeft: 6,
            paddingRight: 6,
            borderRadius: 9,
            backgroundColor: alpha(t.text, 0.06),
            flexShrink: 0,
          }}
        >
          <Label color={muted(t, 0.8)} size={11} lineHeight={14} weight={500}>
            Pal
          </Label>
        </div>

        {!isRunning && block.at && (
          <Label color={muted(t, 0.55)} size={META.size} lineHeight={META.lineHeight} style={{ flexShrink: 0 }}>
            {clockTime(block.at)}
          </Label>
        )}

        {isRunning && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, minWidth: 0 }}>
            <div testId={`pal-consultation-status:${block.consultationId}`} style={{ display: 'flex', flexShrink: 1, minWidth: 0, overflow: 'hidden' }}>
              <SwapOnChange active={liveStatusText} style={{ minWidth: 0, flexShrink: 1 }}>
                {live?.pending_request
                  ? <Label size={META.size} color={t.link}>{liveStatusText}</Label>
                  : <Shimmer text={liveStatusText} color={muted(t)} size={META.size} lineHeight={META.lineHeight} />}
              </SwapOnChange>
            </div>
            {block.at && <Elapsed since={block.at} />}
            <div style={{ flexGrow: 1 }} />
            <Button
              variant="ghost"
              size="sm"
              testId={`pal-consultation-stop:${block.consultationId}`}
              disabled={stopping}
              onClick={handleStop}
            >
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          </div>
        )}
      </div>

      {/* Expandable tool activity */}
      {block.tools.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <div
            testId={`pal-consultation-tools-toggle:${block.consultationId}`}
            role="button"
            tabIndex={0}
            aria-expanded={toolsOpen}
            aria-label={toolSummaryLabel(block.tools.length)}
            onClick={() => setToolsOpen(!toolsOpen)}
            onKeyDown={(e: { key?: string; preventDefault?: () => void }) => {
              const k = e.key?.toLowerCase()
              if (k === 'enter' || k === 'space' || e.key === ' ') { e.preventDefault?.(); setToolsOpen(!toolsOpen) }
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              paddingTop: 2,
              paddingBottom: 2,
              cursor: 'pointer',
              alignSelf: 'flex-start',
            }}
          >
            <Label color={muted(t, 0.72)} size={META.size} lineHeight={META.lineHeight}>
              {toolSummaryLabel(block.tools.length)}
            </Label>
            <Chevron open={toolsOpen} size={12} color={muted(t, 0.65)} />
          </div>
          <Collapse open={toolsOpen} testId={`pal-consultation-tools-panel:${block.consultationId}`}>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                paddingLeft: 10,
                paddingTop: 2,
                paddingBottom: 4,
                borderLeftWidth: 1,
                borderColor: alpha(t.border, 0.7),
              }}
            >
              {block.tools.map((tool) => (
                <div
                  key={tool.id}
                  testId={`pal-consultation-tool:${tool.id}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}
                >
                  <Icon
                    source={tool.is_error ? T.alert : tool.completed ? T.check : T.hammer}
                    size={12}
                    color={tool.is_error ? t.red : tool.completed ? t.green : muted(t, 0.6)}
                    style={{ flexShrink: 0 }}
                  />
                  <Label color={t.text} size={META.size} lineHeight={18} weight={500} style={{ flexShrink: 0 }}>
                    {tool.name}
                  </Label>
                  {tool.summary && (
                    <Label color={muted(t, 0.75)} size={META.size} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>
                      {tool.summary}
                    </Label>
                  )}
                </div>
              ))}
            </div>
          </Collapse>
        </div>
      )}

      {/* Full-width reading prose body (no bubble) */}
      {block.text.trim().length > 0 && (
        <div testId={`pal-consultation-body:${block.consultationId}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          {isRunning ? (
            <StreamMarkdown
              source={block.text}
              theme={markdownTheme}
              style={{ minWidth: 0, width: '100%', fontFamily: FONT_UI, fontSize: TEXT.size, lineHeight: TEXT.lineHeight, color: t.text, userSelect: 'text' }}
            />
          ) : (
            <BoundedMarkdown text={block.text} />
          )}
        </div>
      )}

      {/* Failed state */}
      {isFailed && (
        <div
          testId={`pal-consultation-error:${block.consultationId}`}
          role="alert"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 2 }}
        >
          <Icon source={T.alert} size={13} color={t.red} style={{ flexShrink: 0 }} />
          <Label color={t.red} size={META.size} lineHeight={META.lineHeight} style={{ flexShrink: 1, minWidth: 0 }}>
            {block.error || 'This Pal could not respond.'}
          </Label>
          <Button
            variant="secondary"
            size="sm"
            testId={`pal-consultation-retry:${block.consultationId}`}
            disabled={retrying}
            onClick={handleRetry}
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}

      {/* Stopped state */}
      {isStopped && (
        <div
          testId={`pal-consultation-stopped:${block.consultationId}`}
          style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 2 }}
        >
          <Label color={muted(t, 0.72)} size={META.size} lineHeight={META.lineHeight}>
            Stopped
          </Label>
          <Button
            variant="ghost"
            size="sm"
            testId={`pal-consultation-retry:${block.consultationId}`}
            disabled={retrying}
            onClick={handleRetry}
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}

      {/* Settled action row */}
      {!isRunning && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2, marginLeft: -6 }}>
          <Button
            variant="ghost"
            size="sm"
            testId={`pal-consultation-reply:${block.consultationId}`}
            onClick={handleReply}
          >
            Reply
          </Button>
          {block.text.trim().length > 0 && (
            <CopyAction text={block.text} testId={`pal-consultation-copy:${block.consultationId}`} />
          )}
          <Menu
            align="start"
            minWidth={176}
            testId={`pal-consultation-menu:${block.consultationId}`}
            trigger={(open) => (
              <IconButton
                icon={A.threadActions}
                motion="threadActions"
                label={`More actions for ${displayName}`}
                size="sm"
                glyph={13.5}
                active={open}
                tabIndex={-1}
                style={{ pointerEvents: 'none' }}
              />
            )}
          >
            {openDetails && (
              <MenuItem
                id="view-pal"
                testId={`pal-consultation-details:${block.consultationId}`}
                icon={N.settings}
                motion="settings"
                label="View Pal details"
                onSelect={openDetails}
              />
            )}
            {openDetails && <MenuSeparator />}
            {isCompleted && (
              <MenuItem
                id="retry"
                testId={`pal-consultation-menu-retry:${block.consultationId}`}
                icon={T.rotateCcw}
                motion="regenerate"
                label="Retry"
                disabled={retrying}
                onSelect={handleRetry}
              />
            )}
            <MenuItem
              id="copy"
              testId={`pal-consultation-menu-copy:${block.consultationId}`}
              icon={T.copy}
              motion="copyMessage"
              label="Copy"
              disabled={!block.text.trim()}
              onSelect={() => copyText(block.text)}
            />
          </Menu>
        </div>
      )}
    </div>
  )
})
