import { useEffect, useState, type ReactNode } from 'react'
import { RpcCallError } from '../../../../packages/koko-client/src/client.ts'
import { formatBytes } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { codes, providerDisplayName, PROVIDER_DISPLAY_NAME, type ProviderKind, USAGE_LIMITS_CHANGED_NOTIFICATION, type MachineLoad, type Thread, type UsageLimitsResult } from '../../../../packages/koko-client/src/types.ts'
import { useRefreshPoint } from '../coordinator/rotation.ts'
import { useControls } from '../kit/controls.ts'
import { useWindowVisible } from '../kit/Spin.tsx'
import { goPage } from '../nav/history.ts'
import { Tip } from '../nav/overlay.tsx'
import { machineNameOf } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { tokens } from '../shared/lib/format.ts'
import { contextUsage, limitFillPercent, limitLabel, limitPace, limitPaceTickPercent, limitTone, limitUsageLabel, limitUsed, resetLabel, staleCaption } from '../shared/lib/providerUsage.ts'
import { isWindowFocused } from '../shell/window.ts'
import { breakdownLine, contributorRows, pressureLabel } from '../shell/memoryPressure.ts'
import { requireThreadClient, selectThread, useApp, useFrozenPane, useThreadLive } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { setUsageAnchor } from '../usage/accounts.ts'
import { useSettings } from '../settings/store.ts'
import { useLimitFillMode } from '../usage/fillMode.ts'
import { DetailRow, DetailSection, EmptyDetail } from './detailParts.tsx'
import { capacity, threadLimits } from './telemetryData.ts'

interface Props { thread: Thread; machineId?: string; scope: string }

function Metric({ testId, label, value, fill, tick, tone, tooltip, onClick }: {
  testId: string; label: string; value: string; fill: number | null; tick?: number | null
  tone?: 'normal' | 'warning' | 'critical'; tooltip: string; onClick?: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const color = tone === 'critical' ? c.danger : tone === 'warning' ? t.warning : ink(t, 0.68)
  return <Tip side="left" sideOffset={12} size={26} label={tooltip}>
    <div testId={testId} tabIndex={0} role={onClick ? 'button' : undefined} aria-label={`${label}: ${value}. ${tooltip}`}
      onClick={onClick} onKeyDown={onClick ? e => { if (e.key === 'enter' || e.key === 'space') onClick() } : undefined}
      style={{ display: 'flex', alignItems: 'center', width: '100%', minWidth: 0, height: 26, gap: 8, paddingLeft: 6, paddingRight: 6, borderRadius: 6,
        hover: { backgroundColor: c.ghost.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus },
        ...(onClick && { cursor: 'pointer', active: { backgroundColor: c.ghost.press } }) }}>
      <Label size={13} color={t.textSecondary} truncate style={{ width: onClick ? 98 : 56 }}>{label}</Label>
      <div style={{ display: 'flex', position: 'relative', flexGrow: 1, minWidth: 0, height: 3, borderRadius: 2, backgroundColor: fill === null ? undefined : ink(t, 0.13), pointerEvents: 'none' }}>
        {fill !== null && fill > 0 && <div style={{ width: `${fill}%`, minWidth: 2, height: 3, borderRadius: 2, backgroundColor: color }} />}
        {tick != null && <div style={{ display: 'flex', position: 'absolute', top: -3, left: 0, width: `${Math.max(0, Math.min(100, tick))}%`, justifyContent: 'flex-end' }}>
          <div style={{ flexShrink: 0, width: 1, height: 9, backgroundColor: t.text }} />
        </div>}
      </div>
      <Label size={12} weight={500} color={tone === 'critical' ? c.danger : t.text} truncate style={{ maxWidth: '55%', textAlign: 'right' }}>{value}</Label>
    </div>
  </Tip>
}

function Live({ machineId, children }: { machineId?: string; children: ReactNode }) {
  const visible = useWindowVisible()
  const frozen = useFrozenPane()
  const connected = useApp(s => s.status === 'open')
  const live = useThreadLive(null, machineId)
  if (!visible || frozen) return null
  return (machineId ? live : connected) ? children : <DetailRow label={`${machineNameOf(machineId) ?? 'This machine'} is offline`} />
}

export function UsageDetails(props: Props) {
  const { scope, thread, machineId } = props
  const { kind, instance } = thread.provider
  const { settings } = useSettings()
  if (settings?.usage?.untracked_providers?.includes(kind)) return null
  return <DetailSection scope={scope} id="usage" title="Usage limits" summary={providerDisplayName(kind)}>
    <Live machineId={machineId}><Limits key={`${scope}:${kind}:${instance}`} {...props} /></Live>
  </DetailSection>
}

function Limits({ thread, machineId }: Props) {
  const { kind, instance } = thread.provider
  const mode = useLimitFillMode()
  const session = useApp(s => s.selectedMachineId === machineId && s.open.thread?.id === thread.id ? s.open.providerUsage?.limits : undefined)
  const [snapshot, setSnapshot] = useState<UsageLimitsResult>()
  const [error, setError] = useState<Error>()
  const [attempt, retry] = useState(0)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let disposed = false
    let pending = false
    let revision = 0
    let unsubscribe: (() => void) | undefined
    const receive = (result: UsageLimitsResult) => {
      revision++
      setSnapshot(result)
      setError(undefined)
      setNow(Date.now())
    }
    async function read() {
      const at = revision
      pending = true
      try {
        const client = requireThreadClient(null, machineId)
        unsubscribe ??= client.onNotification(USAGE_LIMITS_CHANGED_NOTIFICATION, data => receive(data as UsageLimitsResult))
        const result = await client.call('usage.limits', { cached: true, untracked_providers: (Object.keys(PROVIDER_DISPLAY_NAME) as ProviderKind[]).filter(provider => provider !== kind), instances: [{ kind, instance }] })
        if (!disposed && at === revision) receive(result)
      } catch (e) {
        if (!disposed && at === revision) setError(asError(e))
      } finally {
        pending = false
      }
    }
    void read()
    const timer = setInterval(() => {
      setNow(Date.now())
      if (!pending && (process.platform !== 'win32' || isWindowFocused())) void read()
    }, 60_000)
    return () => { disposed = true; clearInterval(timer); unsubscribe?.() }
  }, [machineId, kind, instance, attempt])
  const open = () => { setUsageAnchor(kind, instance); goPage('usage') }
  const entry = snapshot && threadLimits(snapshot, thread.provider)
  const limits = entry?.limits ?? session
  const stale = entry && staleCaption(entry, now)
  if (error && !limits?.length) return <ProblemLine error={error} action="read account limits" retry={() => { setError(undefined); retry(n => n + 1) }} testId="environment-usage-problem" />
  if (!limits?.length) return !snapshot || snapshot.refreshing?.includes(kind)
    ? <DetailRow spinning label="Reading account limits…" />
    : <DetailRow testId="environment-usage-open" label="Open Usage" detail="No limits reported for this account." onClick={open} />
  return <>
    {limits.map((limit, index) => {
      const name = limitLabel(limit)
      const used = limitUsed(limit, now)
      const fill = limitFillPercent(used, mode)
      const pace = limitPace(limit, now)
      const value = used === null ? limitUsageLabel(limit, now) : mode === 'used' ? `${Math.round(used)}% used` : `${100 - Math.round(used)}% left`
      const tooltip = [name, limitUsageLabel(limit, now), resetLabel(limit, now), pace?.label, 'Open Usage'].filter(Boolean).join(' · ')
      return <Metric key={`${name}:${index}`} testId={`environment-usage-${index}`} label={name} value={value} fill={fill}
        tick={pace && limitPaceTickPercent(pace.evenLeft, mode)} tone={limitTone(used)} tooltip={tooltip} onClick={open} />
    })}
    {(stale || error) && <DetailRow label="Last reported limits" detail={stale || 'Couldn’t refresh limits. Open Usage to try again.'} onClick={open} />}
  </>
}

export function ContextDetails({ thread, machineId }: Props) {
  const raw = useApp(s => s.selectedMachineId === machineId && s.open.thread?.id === thread.id ? s.open.providerUsage?.context : undefined)
  const lastTurn = useApp(s => {
    if (!raw || s.selectedMachineId !== machineId || s.open.thread?.id !== thread.id) return
    const last = s.open.blocks.at(-1)
    return last?.kind === 'turn_end' ? last.usage : undefined
  })
  const context = contextUsage(raw)
  const refresh = useRefreshPoint(machineId ? undefined : thread, context?.window)
  const t = useTheme()
  const compact = context && refresh && refresh < context.window ? refresh : null
  const used = context?.used ?? raw?.used_tokens
  const value = context ? `${tokens(context.used)} / ${tokens(context.window)}` : used != null && used >= 0 ? `${tokens(used)} tokens` : null
  const detail = context ? `${Math.round(context.percent)}% used · ${context.used.toLocaleString()} of ${context.window.toLocaleString()} tokens` : value
  const turn = lastTurn && (lastTurn.input_tokens || lastTurn.output_tokens || lastTurn.cache_read_tokens)
    ? `Last turn: ${tokens(lastTurn.input_tokens)} in, ${tokens(lastTurn.output_tokens)} out${lastTurn.cache_read_tokens ? `, ${tokens(lastTurn.cache_read_tokens)} cached` : ''}`
    : null
  const tooltip = [detail, compact && `Refresh at ${tokens(compact)}`, turn].filter(Boolean).join(' · ')
  if (!value) return <EmptyDetail id="context" message="No context usage reported" />
  return <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, borderTopWidth: 1, borderColor: t.borderLight, marginTop: 3, paddingTop: 3 }}>
    <Metric testId="environment-context" label="Context" value={value} fill={context?.percent ?? null}
      tick={compact && context ? compact / context.window * 100 : null} tone={limitTone(context?.percent ?? null)}
      tooltip={tooltip} />
  </div>
}

export function MachineLoadDetails(props: Props) {
  return <DetailSection scope={props.scope} id="machineLoad" title="Machine load" summary={machineNameOf(props.machineId)}>
    <Live machineId={props.machineId}><Load key={props.scope} {...props} /></Live>
  </DetailSection>
}

function Load({ thread, machineId }: Props) {
  const [sample, setSample] = useState<MachineLoad>()
  const [error, setError] = useState<Error>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      try {
        const next = await requireThreadClient(null, machineId).call('machines.load', { thread_id: thread.id, memory_detail: true })
        if (disposed) return
        setSample(next)
        timer = setTimeout(read, next.cpu_percent === null && next.cpu_count > 0 ? 1000 : 5000)
      } catch (e) {
        if (!disposed) { setSample(undefined); setError(asError(e)) }
      }
    }
    void read()
    return () => { disposed = true; clearTimeout(timer) }
  }, [thread.id, machineId, attempt])
  if (error instanceof RpcCallError && error.code === codes.METHOD_NOT_FOUND) return <DetailRow label="Machine load unavailable" detail="Update Koko on this machine to see live load." />
  if (error) return <ProblemLine error={error} action="read machine load" retry={() => { setError(undefined); retry(n => n + 1) }} testId="environment-load-problem" />
  if (!sample) return <DetailRow spinning label="Reading machine load…" />
  const cpu = sample.cpu_percent
  return <>
    <Metric testId="environment-cpu" label="CPU" fill={cpu} value={cpu === null ? 'Measuring…' : `${Math.round(cpu)}%`}
      tooltip={`${sample.cpu_count} logical ${sample.cpu_count === 1 ? 'CPU' : 'CPUs'}`} />
    <Capacity label="Memory" total={sample.memory_total_bytes} available={sample.memory_available_bytes} />
    <Capacity label="Disk" total={sample.disk_total_bytes} available={sample.disk_free_bytes} />
    <MemoryPressureRows sample={sample} machineId={machineId} />
  </>
}

/** The pressure level and Koko's own estimated footprint, reported whether or
 * not the low-memory warning is showing. Largest agents link to their threads. */
function MemoryPressureRows({ sample, machineId }: { sample: MachineLoad; machineId?: string }) {
  const memory = sample.memory
  if (!memory) return null
  const breakdown = breakdownLine(memory)
  return <>
    <DetailRow testId="environment-memory-pressure" label="Memory pressure"
      detail={breakdown ? `${pressureLabel(memory.pressure)} · ${breakdown}` : pressureLabel(memory.pressure)} />
    {contributorRows(memory, 3).map((row, index) => (
      <DetailRow key={`${row.label}:${index}`} testId={`environment-memory-agent-${index}`}
        label={row.label} detail={row.detail}
        onClick={row.threadId ? () => void selectThread(row.threadId!, machineId) : undefined} />
    ))}
  </>
}

function Capacity({ label, total, available }: { label: 'Memory' | 'Disk'; total: number | null; available: number | null }) {
  const data = capacity(total, available)
  return <Metric testId={`environment-${label.toLowerCase()}`} label={label} fill={data?.percent ?? null}
    value={data ? `${formatBytes(data.used)} / ${formatBytes(data.total)}` : 'Unavailable'}
    tooltip={data ? `${Math.round(data.percent)}% used · ${formatBytes(data.available)} ${label === 'Disk' ? 'free' : 'available'}` : `This machine didn’t report ${label.toLowerCase()} usage.`} />
}
