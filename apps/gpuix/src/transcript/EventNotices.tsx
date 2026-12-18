// Notices that mark something that happened to the thread rather than work the agent did: an account switch or wait,
// a harness switch, a background compaction. Inside a running turn they stay rows of its work tree (`rows.tsx`), where the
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

type NoticeBlock = Extract<Block, { kind: 'notice' }>

const BACKGROUND_COMPACTION = new Set(['background_compaction', 'background_compaction_discarded'])

function backgroundCompaction(data: JsonValue | null | undefined): boolean {
  return !!data && typeof data === 'object' && !Array.isArray(data) && BACKGROUND_COMPACTION.has(String((data as Record<string, JsonValue>).kind))
}

/** A notice that settles into a wavy event row between turns once its turn ends. */
export function isEventNotice(block: Block): block is NoticeBlock {
  return block.kind === 'notice' && !block.hooks && (!!accountNotice(block.data) || !!harnessSwitchNotice(block.data) || backgroundCompaction(block.data))
}

export const EventNoticeRow = memo(function EventNoticeRow({ block, threadId }: { block: NoticeBlock; threadId: ThreadId }) {
  const t = useTheme()
  const fresh = useFresh(block.at)
  const account = accountNotice(block.data)
  if (account) return <AccountNoticeRow threadId={threadId} text={block.text} notice={account} wave at={block.at} />
  const switched = harnessSwitchNotice(block.data)
  if (switched) return <HarnessSwitchWave block={block} notice={switched} fresh={fresh} />
  return (
    <WavyRow testId="background-compaction" ariaLabel={block.text} fresh={fresh} hint={eventHint(block.at)}>
      <Label color={muted(t)} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{block.text}</Label>
    </WavyRow>
  )
})

/** "∿∿ [mark] Switched to Codex ⌄ ∿∿", opening the handoff the old harness wrote, like a context refresh. */
function HarnessSwitchWave({ block, notice, fresh }: { block: NoticeBlock; notice: HarnessSwitchNotice; fresh: boolean }) {
  const [open, setOpen] = useRowState(`harness-switch:${block.id}`, false)
  return (
    <WavyTicket testId="harness-switch" ariaLabel={block.text} fresh={fresh} hint={eventHint(block.at)} open={open} onToggle={() => setOpen(!open)}
      icon={<ProviderMark kind={notice.to.kind} size={11} />} text={block.text}
      panel={<BoundedMarkdown text={harnessSwitchDetails(notice)} tone="muted" />} />
  )
}
