import { Icon } from '../icons.tsx'
import { T } from '../transcript/glyphs.ts'
import { N } from '../nav/glyphs.ts'
import { useEffect, useState, type ReactElement } from 'react'
import { PICKER_RADIUS } from '../composer/Menu.tsx'
import { HoverCard } from '../kit/HoverCard.tsx'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { formatTokenCount, subagentDetail, subagentThreadPhase, subagentTokenCount, subagentPhaseWord, subagentTypeLabel, subagentSpan } from '../../../../packages/koko-client/src/subagents.ts'
import { plainLine, previewText } from '../../../../packages/koko-client/src/delegations.ts'
import { Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { promptText } from '../../../../packages/koko-client/src/prompts.ts'
import { threadClientOrNull, usePaneAccess } from '../state.ts'
import { Elapsed } from './Elapsed.tsx'
import { shortenPath } from '../shared/lib/format.ts'
import { Para } from '../transcript/kit.tsx'
import { ISLAND, NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { useControls } from '../kit/controls.ts'

const HEIGHTS = [5, 10, 14, 9, 5]
const CYCLE_MS = 1050

function HoverWave() {
  const loop = useLoopRunning(!REDUCED_MOTION)
  const { accent } = useControls()
  return (
    <div ref={loop.ref} aria-hidden {...ISLAND} style={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0, width: 14, height: 14, pointerEvents: 'none' }}>
      {HEIGHTS.map((height, i) => (
        <div key={i} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'matrix', cycleMs: CYCLE_MS, delayMs: i * CYCLE_MS / HEIGHTS.length } } : {})}
          style={{ width: 2, height, borderRadius: 1, backgroundColor: accent, pointerEvents: 'none' }} />
      ))}
    </div>
  )
}

export function SubagentHover({ thread, children }: { thread: Thread; children: ReactElement }) {
  return (
    <HoverCard trigger={children} testId="subagent-hover" side="top" align="start" sideOffset={6}
      delay={400} closeDelay={120} skip={350} rootStyle={{ flexGrow: 1 }} style={{ width: 372 }}>
      <Preview thread={thread} />
    </HoverCard>
  )
}

function Preview({ thread }: { thread: Thread }) {
  const pane = usePaneAccess()
  const t = useTheme()
  const info = thread.subagent
  const phase = subagentThreadPhase(thread)
  const span = subagentSpan(thread)
  const status = info?.status === 'waiting' ? 'Waiting' : info?.status === 'stopping' ? 'Stopping'
    : subagentPhaseWord(thread).replace(/^./, c => c.toUpperCase())
  const color = phase === 'failed' ? t.red : t.textSecondary
  const activity = subagentDetail(thread)?.text
  const detail = activity && activity.length > 36
    ? activity.replace(/\S*[\\/]\S+/g, path => shortenPath(path.replaceAll('\\', '/'), 2))
    : activity
  const result = previewText(info?.result) || (phase !== 'working' ? detail : null)
  const block = !result && info?.tool_call_id
    ? pane.get().open.blocks.find(b => b.kind === 'tool' && b.call.id === info.tool_call_id) : null
  const input = block?.kind === 'tool' ? block.call.input : null
  const prompt = input && typeof input === 'object' && !Array.isArray(input)
    ? ('prompt' in input ? input.prompt : 'task' in input ? input.task : null) : null
  // Codex launches have no parent tool block. Read the opening messages
  // only while the card is mounted, from the machine that owns this child.
  const [assignment, setAssignment] = useState('')
  const readChild = thread.provider.kind === 'codex' && !result && !prompt
  useEffect(() => {
    setAssignment('')
    if (!readChild) return
    const client = threadClientOrNull(thread.id)
    if (!client) return
    let active = true
    void client.call('events.range', { thread_id: thread.id, after_seq: 0, limit: 16 }).then(({ events }) => {
      if (!active) return
      for (const event of events) {
        if (event.kind !== 'turn_started' && event.kind !== 'message_steered') continue
        const text = promptText(event.message).trim()
        if (!text || text === 'Subagent' || text === thread.title) continue
        setAssignment(text)
        break
      }
    }).catch(() => { /* The activity line remains available offline. */ })
    return () => { active = false }
  }, [readChild, thread.id, thread.title])
  // GPUI clamps each paragraph separately. Keep long assignments to a single preview.
  const source = result || (typeof prompt === 'string' ? prompt : assignment)
  const summary = plainLine(source.slice(0, 2048).replace(/\s+/g, ' '), 132)
  const calls = info?.stats?.tool_uses
  const usage = [formatTokenCount(subagentTokenCount(thread)), calls != null && `${calls} tool call${calls === 1 ? '' : 's'}`].filter(Boolean).join(' · ')
  const model = [subagentTypeLabel(info?.agent_type), thread.model, thread.effort].filter(Boolean).join(' · ')
  return (
    <div style={{ display: 'flex', flexDirection: 'column', backgroundColor: t.popover, borderRadius: PICKER_RADIUS - 1, padding: 14, gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <ProviderMark kind={thread.provider.kind} size={14} />
        <Label color={t.text} size={14} lineHeight={20} weight={500} style={{ flexGrow: 1, minWidth: 0, lineClamp: 2, textOverflow: 'ellipsis' }}>{thread.title?.replace(/\s+/g, ' ') || 'Subagent'}</Label>
        {span && <Elapsed startedAt={span.startedAt} endedAt={span.endedAt} size={12} color={t.textSecondary} />}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {phase === 'working' ? <HoverWave /> : <Icon source={phase === 'failed' ? T.alert : phase === 'stopped' ? N.stop : T.check} size={14} color={color} />}
        <Label color={color} size={12} lineHeight={18} style={{ flexShrink: 0 }}>{status}</Label>
        {phase === 'working' && detail && <Label color={t.text} size={12} truncate style={{ minWidth: 0, flexGrow: 1 }}>{`·  ${detail}`}</Label>}
      </div>
      {!!summary && summary !== status && (
        <Para color={result ? t.text : t.textSecondary} size={13} lineHeight={19} style={{ lineClamp: 3, maxHeight: 57, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {summary}
        </Para>
      )}
      {(model || usage) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 9, marginTop: 2, borderTopWidth: 1, borderColor: t.border }}>
          <Label color={t.textSecondary} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>{model}</Label>
          {!!usage && <Label color={t.textSecondary} size={12} style={{ flexShrink: 0 }}>{usage}</Label>}
        </div>
      )}
    </div>
  )
}
