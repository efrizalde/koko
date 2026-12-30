// Settings → Storage (#298): what Koko's data takes on this computer, and reclaiming the database's unused space.
// Shows only an action that can run: a reason replaces the button whenever reclaiming cannot start.
import { useEffect, useRef, useState } from 'react'
import type { StorageReclaimStatus, StorageStats } from '../../../../packages/koko-client/src/types.ts'
import { STORAGE_RECLAIM_PROGRESS_NOTIFICATION } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { MeterFill } from '../motion/Meter.tsx'
import { osLabels } from '../platform/os.ts'
import { openSystemSettings } from './external.ts'
import { toastProblem } from '../problems/toast.ts'
import { getClient } from '../state.ts'
import { Label, REDUCED_MOTION, ink, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { Row, Section } from './controls.tsx'
import { FactoryReset } from './FactoryReset.tsx'
import { canFactoryReset } from '../shell/factoryResetRun.ts'
import { useResource } from './resource.ts'
import { InlineSkeleton, SKELETON_FADE, SkeletonBar } from './skeletons.tsx'
import { commandHistorySpoken } from './commandHistorySpoken.ts'
import { StorageWorktrees } from './StorageWorktrees.tsx'

/** Below this the daemon reports nothing to reclaim (`NOTHING_TO_RECLAIM_BYTES`). */
const NOTHING_TO_RECLAIM = 32 * 1024 * 1024
const METER = 451
const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never
const counts = new Intl.NumberFormat()

/** Sizes as Finder and Explorer write them: decimal units, one decimal under 100. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1000) return `${Math.max(0, Math.round(bytes) || 0)} bytes`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1000, unit = 0
  // Promote at 999.5 of a unit, so a size just under 1 MB reads 1.0 MB,
  // never 1000 KB. The decimal drops once rounding reaches 100.
  while (value >= 999.5 && unit < units.length - 1) { value /= 1000; unit++ }
  return `${value >= 99.95 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export type ReclaimView =
  | { kind: 'loading' }
  | { kind: 'idle'; free: number }
  | { kind: 'moving' }
  | { kind: 'reclaiming'; written: number | null; total: number }
  | { kind: 'done'; freed: number }
  | { kind: 'low-disk'; need: number; free: number }
  | { kind: 'nothing' }
  | { kind: 'failed' }

/** Which state the Reclaim row is in. Running wins, then the last outcome, then what keeps it from starting. */
export function reclaimView(stats: StorageStats | null): ReclaimView {
  if (!stats) return { kind: 'loading' }
  const reclaim = stats.reclaim
  if (reclaim.state === 'running') return { kind: 'reclaiming', written: reclaim.finishing ? null : reclaim.written_bytes ?? null, total: reclaim.total_bytes }
  if (reclaim.state === 'done' && reclaim.freed_bytes > 0) return { kind: 'done', freed: reclaim.freed_bytes }
  if (reclaim.state === 'failed') return { kind: 'failed' }
  if (!stats.media_rewrite.done) return { kind: 'moving' }
  const files = stats.reclaimable_files_bytes ?? 0
  const compacting = stats.reclaimable_bytes >= NOTHING_TO_RECLAIM
  if (!compacting && files === 0) return { kind: 'nothing' }
  if (compacting && stats.free_disk_bytes != null && stats.free_disk_bytes < stats.needed_disk_bytes) return { kind: 'low-disk', need: stats.needed_disk_bytes, free: stats.free_disk_bytes }
  return { kind: 'idle', free: stats.reclaimable_bytes + files }
}

export const STORAGE_FAILED = 'Koko could not read the sizes. Reopen this page to try again.'
export const STORAGE_RECLAIM_FAILED = 'Reclaiming stopped before it finished.'
export const STORAGE_RECLAIM_FAILED_BODY = 'Your data is unchanged. Try again, and keep Koko open until it’s done.'

/**
 * Spoken summary for the Storage section. The loading, failed, and
 * reclaim lines are plain text with no live role, so the announcer is
 * their single spoken source. Progress numbers stay out: reclaim
 * notifications and the image move poll would re-announce them every
 * few seconds, so those states speak once by name. While images are
 * still moving, sizes stay out too, since the poll grows them as
 * files land; settled sizes speak once the rewrite finishes.
 */
export function storageSpoken(stats: StorageStats | null, error: boolean, here: string, starting = false): string {
  if (!stats) return error ? STORAGE_FAILED : 'Reading storage sizes.'
  if (starting) return 'Starting reclaim.'
  const view = reclaimView(stats)
  if (!stats.media_rewrite.done) {
    const moving = 'Images are still moving out of the database.'
    switch (view.kind) {
      case 'reclaiming': return `Reclaiming space. ${moving}`
      case 'done': return `Freed ${formatBytes(view.freed)}. ${moving}`
      case 'failed': return `${STORAGE_RECLAIM_FAILED} ${STORAGE_RECLAIM_FAILED_BODY} ${moving}`
      default: return moving
    }
  }
  const sizes = `Storage ready. Database ${formatBytes(stats.database_bytes)}, images and files ${formatBytes(stats.files_bytes)}${(stats.terminal_scrollback_bytes ?? 0) > 0 ? `, terminal history ${formatBytes(stats.terminal_scrollback_bytes!)}` : ''}.`
  switch (view.kind) {
    case 'idle': return `${sizes} About ${formatBytes(view.free)} can be reclaimed.`
    case 'moving': return `${sizes} Images are still moving out of the database.`
    case 'reclaiming': return `${sizes} Reclaiming space.`
    case 'done': return `${sizes} Freed ${formatBytes(view.freed)}.`
    case 'low-disk': return `${sizes} Reclaiming needs about ${formatBytes(view.need)} free, and ${here} has ${formatBytes(view.free)}.`
    case 'nothing': return `${sizes} Nothing to reclaim.`
    case 'failed': return `${sizes} ${STORAGE_RECLAIM_FAILED} ${STORAGE_RECLAIM_FAILED_BODY}`
    case 'loading': return sizes
  }
}

/** The daemon's numbers, kept current while the page is open: progress arrives as notifications, the rewrite is read every few seconds. */
function useStorageStats() {
  const resource = useResource('storage.stats', {})
  const [stats, setStats] = useState<StorageStats | null>(null)
  useEffect(() => { if (resource.data) setStats(resource.data) }, [resource.data])
  useEffect(() => getClient()?.onNotification(STORAGE_RECLAIM_PROGRESS_NOTIFICATION, (params) => {
    const reclaim = params as StorageReclaimStatus
    setStats((current) => current && { ...current, reclaim })
    if (reclaim.state !== 'running') resource.refresh()
  }), [])
  const moving = !!stats && !stats.media_rewrite.done
  useEffect(() => {
    if (!moving) return
    const id = setInterval(() => resource.refresh(), 4000)
    return () => clearInterval(id)
  }, [moving])
  return { stats, error: resource.error, loading: resource.loading, setStats, refresh: resource.refresh }
}

/** A number that steps down to a new value once (a few text changes, not per-frame motion); Reduce Motion jumps. */
function useSteppedBytes(target: number | null): number | null {
  const [shown, setShown] = useState(target)
  const from = useRef(target)
  useEffect(() => {
    if (target == null) { setShown(null); return }
    const start = from.current
    from.current = target
    if (start == null || start <= target || REDUCED_MOTION) { setShown(target); return }
    const steps = 6
    const timers = Array.from({ length: steps }, (_, i) => setTimeout(() => setShown(Math.round(start - ((start - target) * (i + 1)) / steps)), 70 * (i + 1)))
    return () => timers.forEach(clearTimeout)
  }, [target])
  return shown
}

function Value({ bytes, loading = false }: { bytes: number | null; loading?: boolean }) {
  const t = useTheme()
  if (bytes == null && loading) return <InlineSkeleton width={56} height={14} padY={3} label="Loading storage size" />
  return <Label color={t.textSecondary} size={14} lineHeight={21} style={TABULAR}>{bytes == null ? '-' : formatBytes(bytes)}</Label>
}

/** A 4 px accent meter on an ink 12 % track, 8 px below the text above it, and one tertiary line. */
function Progress({ value, line, testId }: { value: number; line?: string; testId: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8, minWidth: 0, maxWidth: METER, width: '100%', overflow: 'hidden' }}>
    <div style={{ display: 'flex', width: METER, height: 4, borderRadius: 2, backgroundColor: ink(t, 0.12), overflow: 'hidden' }}>
      <MeterFill testId={testId} value={value} length={METER} thickness={4} radius={2} color={t.switchOn} />
    </div>
    {line && <Label color={t.textTertiary} size={12} lineHeight={16} style={TABULAR}>{line}</Label>}
  </div>
}

function Described({ children, extra }: { children: React.ReactNode; extra?: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flexShrink: 1, width: '100%' }}>{children}{extra}</div>
}

/** Terminal command history (#113): kept on this machine only, bounded, and clearable here. */
function CommandHistory() {
  const t = useTheme()
  const history = useResource('terminals.history.list', { limit: 1 })
  const [confirming, setConfirming] = useState(false)
  const [clearing, setClearing] = useState(false)
  const total = history.data?.total
  const cap = history.data?.cap
  const clear = () => {
    const client = getClient()
    if (!client || clearing) return
    setClearing(true)
    void client.call('terminals.history.clear', {}).then(
      () => { setConfirming(false); history.refresh() },
      (error) => toastProblem(error, { action: 'clear command history' }),
    ).finally(() => setClearing(false))
  }
  return <>
    <div testId="command-history-announcer" role="status" aria-live="polite" aria-label={commandHistorySpoken({ total: total ?? null, cap: cap ?? null, loading: history.loading, failed: !!history.error, clearing })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="terminal-history" title="Terminal command history">
    <Row title="Recorded commands" description={total == null && history.loading
      ? <InlineSkeleton width={280} height={13} label="Loading command history" />
      : <Label color={t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: METER, width: '100%' }}>
          {total == null ? 'Commands run in Koko terminals, with their exit status. They stay on this computer.' : `${counts.format(total)} of ${counts.format(cap ?? 0)} kept on this computer. Commands run in Koko terminals, with their exit status; secret-looking commands are masked in lists.`}
        </Label>}>
      {confirming
        ? <div style={{ display: 'flex', gap: 6 }}>
            <Button testId="history-clear-confirm" variant="destructive" busy={clearing} onClick={clear}>Clear all</Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>Keep</Button>
          </div>
        : <Button testId="history-clear" disabled={!total} onClick={() => setConfirming(true)}>Clear history</Button>}
    </Row>
    </Section>
  </>
}

export function Storage() {
  const { stats, error, loading, setStats, refresh } = useStorageStats()
  const [starting, setStarting] = useState(false)
  const start = () => {
    const client = getClient()
    if (!client || starting) return
    setStarting(true)
    void client.call('storage.reclaim', {}).then(
      (reclaim) => setStats((current) => current && { ...current, reclaim }),
      () => setStats((current) => current && { ...current, reclaim: { state: 'failed', message: '' } }),
    ).finally(() => { setStarting(false); refresh() })
  }
  return <><StorageView stats={stats} error={!!error} loading={loading} starting={starting} onReclaim={start} /><StorageWorktrees /><CommandHistory />{canFactoryReset() && <FactoryReset />}</>
}

/** The page for given numbers; `storage.fixture.tsx` renders each state with it. */
export function StorageView({ stats, error = false, loading = stats == null && !error, starting = false, onReclaim }: { stats: StorageStats | null; error?: boolean; loading?: boolean; starting?: boolean; onReclaim: () => void }) {
  const t = useTheme()
  const view = reclaimView(stats)
  const database = useSteppedBytes(stats?.database_bytes ?? null)
  const here = osLabels().thisComputerInline
  const rewrite = stats?.media_rewrite
  const start = onReclaim
  const secondary = (text: string) => <Label color={t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: METER, width: '100%' }}>{text}</Label>

  let description: React.ReactNode = null
  let action: React.ReactNode = null
  switch (view.kind) {
    case 'loading':
      description = error
        ? secondary(STORAGE_FAILED)
        : loading
          ? (
              <div aria-busy="true" paintTransform={SKELETON_FADE} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4, paddingBottom: 4 }}>
                <SkeletonBar width={300} height={13} radius={5} />
                <SkeletonBar width={200} height={12} radius={5} />
              </div>
            )
          : secondary('-')
      break
    case 'idle':
      description = secondary(`Compacts the database to free about ${formatBytes(view.free)}. It takes a few minutes, and you can keep working.`)
      action = <Button testId="storage-reclaim" busy={starting} onClick={start}>Reclaim space</Button>
      break
    case 'moving':
      description = secondary('Available once images finish moving out of the database. Older threads keep showing their images.')
      action = <Button testId="storage-reclaim" disabled>Reclaim space</Button>
      break
    case 'reclaiming':
      description = <Described extra={<Progress testId="storage-reclaim-meter" value={view.written == null ? 1 : view.written / Math.max(1, view.total)} line={view.written == null ? undefined : `${formatBytes(view.written)} of ${formatBytes(view.total)} written`} />}>
        {secondary('Compacting the database. You can keep working; new messages may wait a few seconds at the end.')}
      </Described>
      action = <Button testId="storage-reclaim" busy>Reclaim space</Button>
      break
    case 'done':
      description = <div testId="storage-freed" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Icon source={N.check} size={14} color={t.green} /><Label color={t.text} size={14} lineHeight={21.7} style={TABULAR}>{`Freed ${formatBytes(view.freed)}.`}</Label></div>
      break
    case 'low-disk':
      description = secondary(`Needs about ${formatBytes(view.need)} free to run, and ${here} has ${formatBytes(view.free)}. Free up some space, then try again.`)
      if (process.platform === 'darwin') action = <Button testId="storage-open-settings" onClick={() => void openSystemSettings('x-apple.systempreferences:com.apple.settings.Storage').catch((error) => toastProblem(error, { action: 'open System Settings' }))}>Open storage settings</Button>
      break
    case 'nothing':
      description = secondary('Nothing to reclaim. The database has no unused space.')
      break
    case 'failed':
      // GPUIX text has one colour per label: the red first sentence sits on its own line.
      description = <div style={{ display: 'flex', flexDirection: 'column', maxWidth: METER, width: '100%' }}>
        <Label color={t.red} size={14} lineHeight={21.7}>{STORAGE_RECLAIM_FAILED}</Label>
        {secondary(STORAGE_RECLAIM_FAILED_BODY)}
      </div>
      action = <Button testId="storage-reclaim" busy={starting} onClick={start}>Try again</Button>
      break
  }

  const movingLine = rewrite && !rewrite.done
    ? rewrite.total > 0 ? `Moving images out of the database · ${counts.format(Math.min(rewrite.processed, rewrite.total))} of ${counts.format(rewrite.total)}` : 'Moving images out of the database'
    : null
  return <>
    <div testId="storage-announcer" role="status" aria-live="polite" aria-label={storageSpoken(stats, error, here, starting)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="storage" title="Storage">
    <Row title="Database" description="Threads, their history and settings."><Value bytes={database} loading={loading && !error} /></Row>
    <Row title="Images and files" description={movingLine
      ? <Described extra={<Progress testId="storage-move-meter" value={rewrite!.total ? rewrite!.processed / rewrite!.total : 0} line={movingLine} />}>{secondary('Screenshots, pasted images and documents agents read.')}</Described>
      : 'Screenshots, pasted images and documents agents read.'}><Value bytes={stats?.files_bytes ?? null} loading={loading && !error} /></Row>
    {(stats?.terminal_scrollback_bytes ?? 0) > 0 && <Row title="Terminal history" description="Kept in memory so terminals can reconnect mid-scroll."><Value bytes={stats!.terminal_scrollback_bytes!} /></Row>}
    <div testId={`storage-reclaim-${view.kind}`} style={{ display: 'flex', flexDirection: 'column' }}>
      <Row title="Reclaim space" description={description}>{action}</Row>
    </div>
    </Section>
  </>
}
