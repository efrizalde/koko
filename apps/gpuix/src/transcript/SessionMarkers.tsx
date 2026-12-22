// The quiet event lines between turns from issue #297: "New session" after `/clear`, "Opus 5.5 · High" when the model or
// effort changed, the permission mode or branch the next turn runs under, an agent update, the fork boundary, a rewind, a
// long pause and "Where you left off". Each is a wavy-rule row (`WavyLine.tsx`) with the label between the waves; hovering
// the label says when (`eventLines.ts`). The markers come from the shared projection (`session_cleared`,
// `settings_changed`, `context_changed`, `agent_updated`, `forked`); they arrive like the refresh row and never move after.
import { memo } from 'react'
import { branchChangeText, changeText, permissionChangeParts, settingsChangeParts, type ChangeParts } from '../../../../packages/koko-client/src/transcript.ts'
import { providerDisplayName } from '../../../../packages/koko-client/src/types.ts'
import { G } from '../composer/glyphs.ts'
import { N } from '../nav/glyphs.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { formatEffort } from '@/lib/format'
import { modelNameIn, threadModels } from '../composer/modelName.ts'
import { useComposer } from '../composer/store.ts'
import { openThread } from '../nav/history.ts'
import { useApp } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { T } from './glyphs.ts'
import { muted } from './kit.tsx'
import { useFresh } from './motion.tsx'
import { useRowState } from './store.ts'
import { eventHint, rewindLabel } from './eventLines.ts'
import { waveColor, WavyRow, WavyTicket } from './WavyLine.tsx'

const LABEL = { size: 12, lineHeight: 16 }

/** "Effort: Medium → High": the old value quieter than the new one, so the eye lands on what it is now. */
function ChangeLabel({ parts }: { parts: ChangeParts }) {
  const t = useTheme()
  const text = { size: LABEL.size, lineHeight: LABEL.lineHeight }
  return (
    <>
      {parts.label && <Label color={muted(t)} {...text} style={{ flexShrink: 0 }}>{`${parts.label}:`}</Label>}
      {parts.before && <Label color={muted(t, 0.55)} {...text} truncate style={{ flexShrink: 1, minWidth: 0 }}>{parts.before}</Label>}
      {parts.before && <Label color={muted(t, 0.55)} {...text} style={{ flexShrink: 0 }}>→</Label>}
      <Label color={muted(t)} {...text} truncate style={{ flexShrink: 1, minWidth: 0 }}>{parts.after}</Label>
    </>
  )
}

export const SessionClearedRow = memo(function SessionClearedRow({ block }: { block: Extract<Block, { kind: 'session_cleared' }> }) {
  const t = useTheme()
  return (
    <WavyRow testId="session-cleared" ariaLabel="New session" fresh={useFresh(block.at)} hint={eventHint(block.at)}>
      <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight}>New session</Label>
    </WavyRow>
  )
})

/** The fork boundary (#277): where this thread branched off its source.
 *  Quiet like the session line, but it names the source and links back, so
 *  copied history never reads as this thread's own. */
export const ForkedRow = memo(function ForkedRow({ block, onOpenMain }: { block: Extract<Block, { kind: 'forked' }>; onOpenMain?: () => void }) {
  const t = useTheme()
  const prefix = onOpenMain ? 'Side chat from' : 'Forked from'
  const open = onOpenMain ?? (() => openThread(block.sourceThreadId))
  return (
    <WavyRow testId="thread-forked" ariaLabel={`${prefix} ${block.sourceTitle}`} fresh={useFresh(block.at)} hint={eventHint(block.at)}>
      <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight} truncate style={{ flexShrink: 1, minWidth: 0 }}>
        {`${prefix} “${block.sourceTitle}”`}
      </Label>
      <div
        testId="thread-forked-open"
        role="button"
        aria-label="Open the original thread"
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') open() }}
        style={{ flexShrink: 0, cursor: 'pointer', borderRadius: 4, hover: { opacity: 0.75 }, focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 1 } }}
      >
        <Label color={t.link} size={LABEL.size} lineHeight={LABEL.lineHeight}>Open</Label>
      </div>
    </WavyRow>
  )
})

/** "∿∿ Where you left off ∿∿": the last turn seen before this visit (`leftOff.ts`). Already there when the thread opens, so
 *  it has no entrance, and the stronger brand tone sets it apart from the events around it. */
export const LeftOffRow = memo(function LeftOffRow({ at }: { at?: number }) {
  const t = useTheme()
  return (
    <WavyRow testId="left-off" role="status" ariaLabel="Where you left off" fresh={false} tone="mark" hint={at ? eventHint(new Date(at).toISOString(), 'You were last here') : undefined}>
      <Label color={waveColor(t, 'mark')} size={LABEL.size} lineHeight={LABEL.lineHeight} weight={500}>Where you left off</Label>
    </WavyRow>
  )
})

/** "∿∿ 🔒 Ask before acting → Full access ∿∿" and "∿∿ ⎇ Now on feat/login ∿∿": the permission mode or branch the next turn
 *  runs under. One line per part that changed. */
export const ContextChangedRow = memo(function ContextChangedRow({ block }: { block: Extract<Block, { kind: 'context_changed' }> }) {
  const t = useTheme()
  const fresh = useFresh(block.at)
  const permission = permissionChangeParts(block)
  const branch = branchChangeText(block)
  const full = block.permissionMode === 'full-access'
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {permission && (
        <WavyRow testId="permission-changed" ariaLabel={`Permissions: ${changeText(permission)}`} fresh={fresh} hint={eventHint(block.at)}>
          <svg source={full ? G.lockOpen : G.lock} style={{ width: 12, height: 12, flexShrink: 0, color: full ? t.fullAccess : muted(t) }} />
          <ChangeLabel parts={permission} />
        </WavyRow>
      )}
      {branch && (
        <WavyRow testId="branch-changed" ariaLabel={block.previousBranch ? `${branch}, was ${block.previousBranch}` : branch} fresh={fresh} hint={eventHint(block.at, block.previousBranch ? `Was ${block.previousBranch}` : undefined)}>
          <svg source={N.branch} style={{ width: 12, height: 12, flexShrink: 0, color: muted(t) }} />
          <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight} truncate style={{ flexShrink: 1, minWidth: 0 }}>{branch}</Label>
        </WavyRow>
      )}
    </div>
  )
})

/** "∿∿ [mark] Claude Code updated ∿∿": the agent updated before the next turn, so a change in how it behaves has a cause. */
export const AgentUpdatedRow = memo(function AgentUpdatedRow({ block }: { block: Extract<Block, { kind: 'agent_updated' }> }) {
  const t = useTheme()
  const text = `${providerDisplayName(block.provider)} updated`
  return (
    <WavyRow testId="agent-updated" ariaLabel={text} fresh={useFresh(block.at)} hint={eventHint(block.at)}>
      <ProviderMark kind={block.provider} size={11} />
      <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight} truncate style={{ flexShrink: 1, minWidth: 0 }}>{text}</Label>
    </WavyRow>
  )
})

/** "∿∿ [mark] Sonnet 5.5 → Opus 5.5 ∿∿", "∿∿ [mark] Effort: Medium → High ∿∿": the model or effort the next turn runs on,
 *  and what it ran on before (`settingsChangeParts`), named as this thread's model picker names them. */
export const SettingsChangedRow = memo(function SettingsChangedRow({ block }: { block: Extract<Block, { kind: 'settings_changed' }> }) {
  const t = useTheme()
  const { provider } = block.change
  const threadId = useApp((s) => s.open.thread?.id)
  const machineId = useApp((s) => s.selectedMachineId)
  const models = useComposer((d) => threadModels(d, threadId, provider, machineId))
  const parts = settingsChangeParts(block.change, (model) => modelNameIn(models, model), formatEffort)
  return (
    <WavyRow testId="settings-changed" ariaLabel={parts.before ? `${parts.label ?? 'Model'} changed from ${parts.before} to ${parts.after}` : `Now on ${parts.after}`} fresh={useFresh(block.at)} hint={eventHint(block.at)}>
      <ProviderMark kind={provider.kind} size={11} />
      <ChangeLabel parts={parts} />
    </WavyRow>
  )
})

/** "∿∿ ↶ Rewound 3 turns · files kept ⌄ ∿∿" before the first turn a rewind took out, opening onto the prompts it removed.
 *  The turns stay below it, marked as history (`Turn.tsx`). */
export const RewindRow = memo(function RewindRow({ block, count, removed }: { block: Extract<Block, { kind: 'reverted' }>; count: number; removed: readonly string[] }) {
  const t = useTheme()
  const [open, setOpen] = useRowState(`rewind:${block.id}`, false)
  const text = rewindLabel(count, block.filesRestored)
  const files = block.filesRestored ? 'Files went back to how they were before these turns.' : 'Files stayed as they were.'
  return (
    <WavyTicket testId="rewound" ariaLabel={text} fresh={useFresh(block.at)} hint={eventHint(block.at)} open={open} onToggle={() => setOpen(!open)}
      icon={<Icon source={T.undo} size={12} color={muted(t)} />} text={text}
      panel={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
          <Label color={muted(t)} size={12} lineHeight={16}>{removed.length ? `${files} Taken out of the conversation:` : files}</Label>
          {removed.map((label, i) => <Label key={i} color={t.text} size={12} lineHeight={16} truncate>{`• ${label}`}</Label>)}
        </div>
      } />
  )
})

/** "∿∿ 3 hours later ∿∿": a long quiet stretch between two turns on the same day (`eventLines.ts` `pauseLabel`). */
export const PauseRow = memo(function PauseRow({ label, at }: { label: string; at?: string }) {
  const t = useTheme()
  return (
    <WavyRow testId="pause" ariaLabel={label} fresh={false} hint={eventHint(at)}>
      <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight}>{label}</Label>
    </WavyRow>
  )
})
