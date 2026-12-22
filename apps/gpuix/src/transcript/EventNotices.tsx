// Notices that mark something that happened to the thread rather than work the agent did: an account switch or wait,
// a harness switch, a compaction (the harness's own, or one Koko made in the background). Inside a running turn they stay rows of its work tree (`rows.tsx`), where the
// live wait and its Cancel belong; once the turn settles they leave the tree (`Turn.tsx`) and become wavy event rows
// between this turn and the next (`Transcript.tsx`), like "New session" and "Opus 5.5 · High".
import { memo } from 'react'
import { accountNotice } from '../../../../packages/koko-client/src/accountNotices.ts'
import { harnessSwitchDetails, harnessSwitchNotice, type HarnessSwitchNotice } from '../../../../packages/koko-client/src/harnessSwitch.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { JsonValue, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { AccountNoticeRow } from './AccountNotice.tsx'
import { eventHint } from './eventLines.ts'
import { muted } from './kit.tsx'
import { BoundedMarkdown } from './markdown.tsx'
import { useFresh } from './motion.tsx'
import { useRowState } from './store.ts'
import { WavyRow, WavyTicket } from './WavyLine.tsx'
import { CompactionLabel, HarnessCompactionWave, noticeCompaction } from './Compaction.tsx'

type NoticeBlock = Extract<Block, { kind: 'notice' }>

const BACKGROUND_COMPACTION = new Set(['background_compaction', 'background_compaction_discarded'])

function backgroundCompaction(data: JsonValue | null | undefined): boolean {
  return !!data && typeof data === 'object' && !Array.isArray(data) && BACKGROUND_COMPACTION.has(String((data as Record<string, JsonValue>).kind))
}

/** A notice that settles into a wavy event row between turns once its turn ends. */
export function isEventNotice(block: Block): block is NoticeBlock {
  return block.kind === 'notice' && !block.hooks && (!!accountNotice(block.data) || !!harnessSwitchNotice(block.data) || backgroundCompaction(block.data) || !!noticeCompaction(block))
}

export const EventNoticeRow = memo(function EventNoticeRow({ block, threadId }: { block: NoticeBlock; threadId: ThreadId }) {
  const fresh = useFresh(block.at)
  const account = accountNotice(block.data)
  if (account) return <AccountNoticeRow threadId={threadId} text={block.text} notice={account} wave at={block.at} />
  const switched = harnessSwitchNotice(block.data)
  if (switched) return <HarnessSwitchWave block={block} notice={switched} fresh={fresh} />
  const compaction = noticeCompaction(block)
  if (compaction) return <HarnessCompactionWave block={block} compaction={compaction} />
  const data = (block.data ?? {}) as Record<string, JsonValue>
  const used = data.kind === 'background_compaction'
  const cost = typeof data.cost_usd === 'number' && data.cost_usd > 0 ? `Cost $${data.cost_usd < 0.01 ? data.cost_usd.toFixed(3) : data.cost_usd.toFixed(2)}` : null
  const hint = [cost, eventHint(block.at)].filter(Boolean).join(' · ') || undefined
  return (
    <WavyRow testId="background-compaction" ariaLabel={block.text} fresh={fresh} hint={hint}>
      {used
        ? <CompactionLabel title="Compacted in the background" before={tokens(data.context_tokens)} after={tokens(data.context_after)} />
        : <CompactionLabel title={block.text} failed />}
    </WavyRow>
  )
})

const tokens = (value: JsonValue | undefined): number | null => (typeof value === 'number' && value > 0 ? value : null)

/** "∿∿ [mark] Switched to Codex ⌄ ∿∿", opening the handoff the old harness wrote, like a context refresh. */
function HarnessSwitchWave({ block, notice, fresh }: { block: NoticeBlock; notice: HarnessSwitchNotice; fresh: boolean }) {
  const [open, setOpen] = useRowState(`harness-switch:${block.id}`, false)
  return (
    <WavyTicket testId="harness-switch" ariaLabel={block.text} fresh={fresh} hint={eventHint(block.at)} open={open} onToggle={() => setOpen(!open)}
      icon={<ProviderMark kind={notice.to.kind} size={11} />} text={block.text}
      panel={<BoundedMarkdown text={harnessSwitchDetails(notice)} tone="muted" />} />
  )
}
