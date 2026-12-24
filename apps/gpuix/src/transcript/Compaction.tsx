// Compaction in the transcript, drawn as what it did to the context rather than as a sentence about it.
//
// One vocabulary for every kind: the shrink glyph, the title, the sizes ("312K → 38K", the old size quieter than the new,
// DESIGN.md "Event lines") and a saving pill in the brand accent ("−88%"). A card that has room adds the meter, two bars
// to scale, so the drop reads at a glance.
//
// The harness's own compaction (an agent compacting mid-turn, or `/compact`) is one row while its turn runs: a shimmer
// "Compacting context…" that settles in place into "Context compacted · 312K → 38K −88%". The projection folds its start
// and finish into that one row (`transcript.ts` `foldCompaction`). Once the turn settles it leaves the work tree and is
// an event line between turns (`EventNotices.tsx`), like a background compaction.
import { memo, type ReactNode } from 'react'
import { compactionSaving, compactionSizes, HARNESS_COMPACTION_COPY, harnessCompaction, harnessCompactionDetail, tokenSize, type HarnessCompaction } from '../../../../packages/koko-client/src/compaction.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { JsonValue } from '../../../../packages/koko-client/src/types.ts'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { PixelMark } from '../kit/PixelMark.tsx'
import { Tip } from '../nav/overlay.tsx'
import type { Theme } from '../theme.ts'
import { useTreeSlot } from '../tree/Tree.tsx'
import { Label, useTheme } from '../ui.tsx'
import { clockTime } from './clock.ts'
import { eventHint } from './eventLines.ts'
import { T } from './glyphs.ts'
import { alpha, fg, muted, RowIcon, ROW_LINE } from './kit.tsx'
import { Shimmer, SwapOnChange, useFresh } from './motion.tsx'
import { WavyRow } from './WavyLine.tsx'

type NoticeBlock = Extract<Block, { kind: 'notice' }>

/** Light mode's brand accent (`brand-accent`, DESIGN.md): olive, since lime vanishes on bone. */
const OLIVE = '#526d28'

/** The brand accent (lime in dark, olive in light) at an opacity. */
export function brandAccent(t: Theme, a = 1): string {
  return alpha(t.variant === 'dark' ? KOKO_COLORS.lime : OLIVE, a)
}

/** The harness compaction a notice stands for, or `null`. */
export function noticeCompaction(block: { text: string; data?: JsonValue | null }): HarnessCompaction | null {
  return harnessCompaction(block.text, block.data ?? null)
}

/** "−88%": how much smaller the context got, in the brand accent. */
export function SavingPill({ before, after }: { before: number | null | undefined; after: number | null | undefined }) {
  const t = useTheme()
  const saving = compactionSaving(before, after)
  if (saving === null) return null
  const dark = t.variant === 'dark'
  return (
    <div testId="compaction-saving" style={{ display: 'flex', alignItems: 'center', height: 16, paddingLeft: 6, paddingRight: 6, borderRadius: 8, flexShrink: 0, backgroundColor: brandAccent(t, dark ? 0.14 : 0.11) }}>
      <Label color={brandAccent(t, dark ? 0.95 : 1)} size={10.5} lineHeight={14} weight={600}>{`−${saving}%`}</Label>
    </div>
  )
}

/** "312K → 38K": the old size quieter than the new. "now 38K" or "from 312K" when only one end is known. */
export function CompactionSizes({ before, after, size = 12, lineHeight = 16 }: { before: number | null | undefined; after: number | null | undefined; size?: number; lineHeight?: number }) {
  const t = useTheme()
  if (before && after != null) {
    return (
      <div testId="compaction-sizes" style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <Label color={muted(t, 0.75)} size={size} lineHeight={lineHeight}>{tokenSize(before)}</Label>
        <Label color={muted(t, 0.55)} size={size} lineHeight={lineHeight}>→</Label>
        <Label color={fg(t, 0.82)} size={size} lineHeight={lineHeight} weight={500}>{tokenSize(after)}</Label>
      </div>
    )
  }
  const only = compactionSizes(before, after)
  return only ? <Label color={muted(t, 0.8)} size={size} lineHeight={lineHeight} style={{ flexShrink: 0 }}>{only}</Label> : null
}

/** One bar on the model's context scale: the current context filled in the brand accent, then the rest of what it held
 *  before compacting in a quiet fill, then the room left up to the model's maximum as an empty outline. Without a known
 *  maximum the bar's end is the size before. A one-line key under it names the three. */
export function CompactionMeter({ before, after, window, testId = 'compaction-meter' }: { before: number; after: number | null; window?: number | null; testId?: string }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const max = window && window >= before ? window : before
  const pct = (tokens: number) => `${Math.max(0, Math.min(100, (tokens / max) * 100))}%`
  const current = after ?? 0
  const accent = brandAccent(t, dark ? 0.85 : 0.9)
  const freed = muted(t, dark ? 0.32 : 0.28)
  const room = max - before
  const swatch = (fill: string | null) => (
    <div style={{ width: 8, height: 8, borderRadius: 2, flexShrink: 0, ...(fill ? { backgroundColor: fill } : { borderWidth: 1, borderColor: muted(t, 0.6) }) }} />
  )
  const key = (fill: string | null, value: string, label: string, testId: string, strong = false) => (
    <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
      {swatch(fill)}
      <Label color={strong ? fg(t, 0.85) : muted(t, 0.9)} size={11.5} lineHeight={16} weight={strong ? 500 : undefined}>{value}</Label>
      <Label color={muted(t, 0.75)} size={11.5} lineHeight={16}>{label}</Label>
    </div>
  )
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
      <div testId={`${testId}-bar`} style={{ position: 'relative', height: 10, borderRadius: 5, borderWidth: 1, borderColor: muted(t, dark ? 0.4 : 0.45), overflow: 'hidden' }}>
        <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: pct(before), backgroundColor: freed }} />
        {after != null && <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: pct(Math.max(current, max * 0.012)), backgroundColor: accent }} />}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        {after != null && key(accent, tokenSize(after), 'now', `${testId}-now`, true)}
        {key(freed, tokenSize(before), 'before', `${testId}-before`)}
        {room > 0 && key(null, tokenSize(room), `left of ${tokenSize(max)}`, `${testId}-room`)}
      </div>
    </div>
  )
}

/** The label of a compaction event line: glyph, title, sizes, saving. */
export function CompactionLabel({ title, before, after, failed, trailing }: { title: string; before?: number | null; after?: number | null; failed?: boolean; trailing?: ReactNode }) {
  const t = useTheme()
  const sized = !failed && (!!before || after != null)
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: 1 }}>
      <RowIcon box={14} size={12} source={T.compact} color={failed ? muted(t, 0.8) : brandAccent(t, t.variant === 'dark' ? 0.8 : 0.9)} />
      <Label color={muted(t)} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{title}</Label>
      {sized && <Label color={muted(t, 0.5)} size={12} lineHeight={16}>·</Label>}
      {sized && <CompactionSizes before={before} after={after} />}
      {sized && <SavingPill before={before} after={after} />}
      {trailing}
    </div>
  )
}

/** A harness compaction inside a running turn's work: "Compacting context…", then "Context compacted · 312K → 38K −88%". */
export const HarnessCompactionRow = memo(function HarnessCompactionRow({ block, compaction, running }: { block: NoticeBlock; compaction: HarnessCompaction; running?: boolean }) {
  const t = useTheme()
  const tree = useTreeSlot()
  const pending = compaction.state === 'running' && !!running
  const stopped = compaction.state === 'running' && !running
  const title = pending ? HARNESS_COMPACTION_COPY.running : stopped ? HARNESS_COMPACTION_COPY.stopped : HARNESS_COMPACTION_COPY.done
  const detail = pending || stopped ? null : harnessCompactionDetail(compaction, block.at)
  const line = (
    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, height: ROW_LINE }}>
      <SwapOnChange kind="state" active={pending ? 'pending' : 'settled'} style={{ justifyContent: 'flex-start', flexShrink: 1, minWidth: 0 }} innerStyle={{ minWidth: 0 }}>
        {pending
          ? <Shimmer text={title} color={muted(t)} />
          : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Label color={muted(t)} lineHeight={ROW_LINE} truncate style={{ flexShrink: 1, minWidth: 0 }}>{title}</Label>
              {!stopped && <CompactionSizes before={compaction.before} after={compaction.after} size={13} lineHeight={ROW_LINE} />}
              {!stopped && <SavingPill before={compaction.before} after={compaction.after} />}
            </div>
          )}
      </SwapOnChange>
    </div>
  )
  return (
    <div testId={`harness-compaction-${pending ? 'running' : stopped ? 'stopped' : 'done'}`} role="status" aria-label={detail ?? title} paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 8, paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
      {pending ? <div style={{ display: 'flex', width: 20, height: 20, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><PixelMark kind="compact" /></div> : <RowIcon box={20} size={16} source={T.compact} color={stopped ? muted(t, 0.8) : brandAccent(t, t.variant === 'dark' ? 0.75 : 0.85)} />}
      {detail ? <Tip label={`${detail} · ${clockTime(block.at)}`} side="top" rootStyle={{ flexShrink: 1, minWidth: 0 }}>{line}</Tip> : line}
      {tree.lines}
    </div>
  )
})

/** A settled turn's harness compaction, as an event line between turns: "∿∿ ⇲ Context compacted · 312K → 38K −88% ∿∿". */
export const HarnessCompactionWave = memo(function HarnessCompactionWave({ block, compaction }: { block: NoticeBlock; compaction: HarnessCompaction }) {
  const fresh = useFresh(block.at)
  const stopped = compaction.state === 'running'
  const title = stopped ? HARNESS_COMPACTION_COPY.stopped : HARNESS_COMPACTION_COPY.done
  const detail = stopped ? null : harnessCompactionDetail(compaction, block.at)
  const when = eventHint(block.at)
  return (
    <WavyRow testId="harness-compaction" ariaLabel={detail ?? title} fresh={fresh} hint={detail ? [detail, when].filter(Boolean).join(' · ') : when}>
      <CompactionLabel title={title} before={compaction.before} after={compaction.after} failed={stopped} />
    </WavyRow>
  )
})

/** The words a compaction event line goes by in the thread menu's Events list and in exports: "Context compacted · 312K → 38K". */
export function compactionEventLabel(block: { text: string; data?: JsonValue | null }): string | null {
  const compaction = noticeCompaction(block)
  if (!compaction) return null
  if (compaction.state === 'running') return HARNESS_COMPACTION_COPY.stopped
  const sizes = compactionSizes(compaction.before, compaction.after)
  return sizes ? `${HARNESS_COMPACTION_COPY.done} · ${sizes}` : HARNESS_COMPACTION_COPY.done
}
