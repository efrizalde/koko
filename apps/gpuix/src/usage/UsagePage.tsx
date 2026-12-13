import { N } from '../nav/glyphs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { resolveAction } from '../problems/actions.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { tokens, usd } from '@/lib/format'
import { PROVIDER_NAMES, limitFillPercent, limitLabel, limitPace, limitPaceTickPercent, limitUsageLabel, limitUsageScreenReaderText, limitUsed, limitTone, resetIn, staleCaption, staleFix, updatedAgo, type LimitFillMode } from '@/lib/providerUsage'
import { setLimitFillMode, useLimitFillMode } from './fillMode.ts'
import { takeUsageAnchor } from './accounts.ts'
import { accountsOfKind, limitsForAccount } from '@/lib/accountUi'
import type { AccountSummary, MachineUsageStatus, QuotaForecast, QuotaSourceStatus, UsageLimitsResult, UsageGroup, UsageRow, UsageSummaryResult, ProviderLimits } from '../../../../packages/koko-client/src/types.ts'
import { PooledDialog, PricingDialog, QuotaSourcesDialog, RedeemDialog } from './PooledDialogs.tsx'
import { ForecastSection } from './Forecast.tsx'
import { ActiveHours } from './ActiveHours.tsx'
import { localOffsetMinutes, tokensText } from './activeHours.ts'
import { forecastProviders } from '../../../../packages/koko-client/src/quotaForecast.ts'
import { getClient, useApp } from '../state.ts'
import { askLimits } from '../nav/live.ts'
import { getNav, useNav } from '../nav/store.ts'
import { Menu, MenuItem, Tip } from '../nav/overlay.tsx'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Rise, SwapOnChange } from '../motion/kit.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { LimitFill } from './AccountMark.tsx'
import { load, save as savePreference } from '../pulls/persist.ts'
import { column, row } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { TextField } from '../kit/Field.tsx'

const PERIODS = [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['all', 'All time']] as const
type Period = typeof PERIODS[number][0]
const count = (r: UsageRow) => r.usage.input_tokens + r.usage.output_tokens
const dayLabel = (key: string, year = false) => new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) })
const TABS = [['usage', 'Usage'], ['limits', 'Limits']] as const
type Tab = typeof TABS[number][0]
const storedTab = load('usage.tab', null)
let lastTab: Tab = storedTab === 'limits' ? 'limits' : 'usage'
type Loaded = { scope: string; revision: number; summary: UsageSummaryResult; daily: UsageSummaryResult; hours: UsageSummaryResult | null; end: string; now: number }

export function UsagePage() {
  const t = useTheme()
  const connection = useApp(s => s.status)
  const running = useApp(s => s.threads.filter(t => t.status === 'running').length)
  const limits = useNav(s => s.limits)
  const fillMode = useLimitFillMode()
  const refreshing = useNav(s => s.limitsRefreshing.length > 0)
  const [accounts, setAccounts] = useState<AccountSummary[]>([])
  const [accountLimits, setAccountLimits] = useState<ProviderLimits[]>([])
  const [machines, setMachines] = useState<MachineUsageStatus[]>([])
  const [quotaSources, setQuotaSources] = useState<QuotaSourceStatus[]>([])
  const [forecast, setForecast] = useState<QuotaForecast | undefined>(undefined)
  const [accountRevision, refreshAccounts] = useState(0)
  const [pooledRevision, refetchPooled] = useState(0)
  const [dialog, setDialog] = useState<{ kind: 'pooled'; entry: ProviderLimits } | { kind: 'redeem'; entry: ProviderLimits } | { kind: 'pricing'; model?: string } | { kind: 'quota' } | null>(null)
  useEffect(() => {
    const client = getClient()
    if (connection !== 'open' || !client) return
    let canceled = false
    // The changed event carries this machine's own reading; pooling happens on the daemon, so re-ask pooled (cached, never a forced re-read).
    const unsubscribe = client.onNotification('usage.limits.changed', () => { if (!canceled) refetchPooled(n => n + 1) })
    void client.call('providers.accounts.list', {}).then(r => { if (!canceled) setAccounts(r.accounts) }, () => {})
    void client.call('usage.limits', { cached: true, all_accounts: true, pooled: true, ...(accountRevision > 0 ? { refresh: true } : {}) }).then(r => {
      if (canceled) return
      setAccountLimits(r.accounts ?? [])
      setMachines(r.machines ?? [])
      setQuotaSources(r.quota_sources ?? [])
      setForecast(r.forecast)
    }, () => {})
    return () => { canceled = true; unsubscribe() }
  }, [connection, accountRevision, pooledRevision])
  const accountFor = (entry: ProviderLimits) => accounts.find(a => a.key && entry.account_key && a.key === entry.account_key) ?? accounts.find(a => a.provider.kind === entry.provider && a.provider.instance === entry.instance)
  const groups = [...new Set([...limits.map(l => l.provider), ...accountLimits.map(l => l.provider)])].flatMap(kind => {
    const pooled = accountLimits.filter(entry => entry.provider === kind && entry.limits.length)
    const cards = pooled.length ? pooled.map(entry => ({ entry, account: accountFor(entry) })) : [{ entry: limits.find(l => l.provider === kind), account: accounts.find(a => a.provider.kind === kind) }].filter((c): c is { entry: ProviderLimits; account: AccountSummary | undefined } => !!c.entry?.limits.length)
    return cards.length ? [{ kind, cards }] : []
  })
  const newest = [...limits, ...accountLimits].reduce<string | undefined>((last, entry) => entry.updated_at && (!last || entry.updated_at > last) ? entry.updated_at : last, undefined)
  const [tab, setTab] = useState<Tab>(lastTab)
  useLayoutEffect(() => {
    if (takeUsageAnchor()) setTab('limits')
  }, [])
  const changeTab = (next: Tab) => { lastTab = next; setTab(next); try { savePreference('usage.tab', next) } catch { /* the choice still holds for this run */ } }
  const [period, setPeriod] = useState<Period>('30')
  const [group, setGroup] = useState<UsageGroup>('provider')
  const [revision, refresh] = useState(0)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failure, setFailure] = useState<{ scope: string; error: Error } | null>(null)
  const [activeDay, setActiveDay] = useState<string | null>(null)
  const [entryPlayed, setEntryPlayed] = useState(false)
  const [entryMotion] = useState(() => !getNav().keyboardNav)
  // The breakdown table rises in when a pointer switches Agent / Model / Day (`t-pane`); the headline numbers swap when a pointer changes the range.
  const [panePlay, setPanePlay] = useState(false)
  const statSalt = useRef(0)
  const previousRunning = useRef(running)
  useEffect(() => { if (running < previousRunning.current) refresh(n => n + 1); previousRunning.current = running }, [running])
  const scope = `${connection}:${period}:${group}`
  useEffect(() => {
    if (connection !== 'open') return
    let canceled = false
    const now = new Date()
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    start.setUTCDate(start.getUTCDate() - Number(period === 'all' ? 30 : period) + 1)
    const since = period === 'all' ? undefined : start.toISOString()
    const client = getClient()!
    const summary = client.call('usage.summary', { group_by: group, since, pooled: true })
    const daily = group === 'day' ? summary : client.call('usage.summary', { group_by: 'day', since, pooled: true })
    // Active hours are in this machine's time. A daemon too old to group by hour leaves the grid out instead of failing the page.
    const hours = client.call('usage.summary', { group_by: 'day_hour', since, pooled: true, utc_offset_minutes: localOffsetMinutes(now) }).catch(() => null)
    void Promise.all([summary, daily, hours]).then(([summary, daily, hours]) => {
      if (!canceled) { setLoaded({ scope, revision, summary, daily, hours, end: now.toISOString().slice(0, 10), now: now.getTime() }); setFailure(null) }
    }, e => { if (!canceled) setFailure({ scope, error: asError(e) }) })
    return () => { canceled = true }
  }, [scope, period, group, revision, connection])
  const data = loaded?.scope === scope ? loaded : null
  const error = failure?.scope === scope ? failure.error : null
  const loading = (!data || data.revision !== revision) && !error
  // The headline numbers keep the last answer while the next one loads, so they can swap instead of vanishing.
  const stats = data ?? loaded
  const rows = data ? [...data.summary.rows].sort((a, b) => group === 'day' ? b.key.localeCompare(a.key) : count(b) - count(a) || b.turns - a.turns) : []
  const max = Math.max(1, ...rows.map(count))
  const chart = data ? Array.from({ length: period === '7' ? 7 : 30 }, (_, i) => {
    const date = new Date(`${data.end}T00:00:00Z`)
    date.setUTCDate(date.getUTCDate() - (period === '7' ? 6 : 29) + i)
    const key = date.toISOString().slice(0, 10)
    const found = data.daily.rows.find(r => r.key === key)
    return { key, n: found ? count(found) : 0 }
  }) : []
  const chartMax = Math.max(1, ...chart.map(d => d.n))
  // Entry only: once the first set of bars has painted, neither virtual remounts
  // nor period/group switches can replay the grow animation.
  useEffect(() => {
    if (!data || entryPlayed) return
    const timer = setTimeout(() => setEntryPlayed(true), 260)
    return () => clearTimeout(timer)
  }, [data, entryPlayed])
  useEffect(() => {
    if (!panePlay || !data) return
    const timer = setTimeout(() => setPanePlay(false), 700)
    return () => clearTimeout(timer)
  }, [panePlay, data])
  // A period chosen from the keyboard also settles the daily bars at once (`keyedPeriod`); a pointer change slides them to the new heights.
  const keyedPeriod = useRef(false)
  const changePeriod = (p: Period) => { keyedPeriod.current = getNav().keyboardNav; if (keyedPeriod.current) statSalt.current++; setEntryPlayed(true); setPeriod(p); setActiveDay(null) }
  const changeGroup = (g: UsageGroup, byKey = false) => { keyedPeriod.current = byKey || getNav().keyboardNav; setEntryPlayed(true); setGroup(g); setPanePlay(!byKey && !getNav().keyboardNav) }
  const refreshAll = () => { refresh(n => n + 1); refreshAccounts(n => n + 1); askLimits(true) }
  const sections: { key: string; content: ReactNode }[] = [
    { key: 'toolbar', content: <div style={{ ...row, justifyContent: 'space-between', gap: 16 }}>
      {tab === 'usage' ? <Menu testId="usage-period" trigger={() => <Button chevron>{PERIODS.find(p => p[0] === period)![1]}</Button>}>
        {PERIODS.map(([value, label]) => <MenuItem key={value} id={value} label={label} checked={period === value} testId={`usage-period-${value}`} onSelect={() => changePeriod(value)} />)}
      </Menu> : <div />}
      {tab === 'usage'
        ? <Segmented aria-label="Group by" value={group} options={[{ value: 'provider', label: 'Agent' }, { value: 'model', label: 'Model' }, { value: 'project', label: 'Project' }, { value: 'day', label: 'Day' }]} onChange={v => changeGroup(v as UsageGroup)} testId="usage-group" />
        : <div style={row}><Label color={t.textSecondary} size={12}>Limit bars fill by</Label><Segmented aria-label="Limit bars fill by" value={fillMode} options={[{ value: 'remaining', label: 'Remaining' }, { value: 'used', label: 'Used' }]} onChange={v => setLimitFillMode(v as LimitFillMode)} testId="usage-fill-mode" /></div>}
      <div style={{ ...row, gap: 8 }}>
        {tab === 'usage' && <Button testId="usage-prices" variant="ghost" label="Prices" onClick={() => setDialog({ kind: 'pricing' })}>Prices</Button>}
        <Tip label={tab === 'usage' ? 'Refresh usage' : 'Refresh limits'}><Button testId="usage-refresh" variant="ghost" icon={N.refresh} label="Refresh" busy={tab === 'usage' ? loading && !!data : refreshing} disabled={tab === 'usage' && loading} onClick={refreshAll} /></Tip>
        <Segmented aria-label="Usage view" value={tab} options={TABS.map(([value, label]) => ({ value, label }))} onChange={v => changeTab(v as Tab)} testId="usage-tab" />
      </div>
    </div> },
  ]
  if (tab === 'limits' && !groups.length) sections.push({ key: 'limits-empty', content: <div style={{ ...column, gap: 10, paddingTop: 30, paddingBottom: 30, alignItems: 'flex-start' }}><Label color={t.text}>{refreshing ? 'Reading account limits…' : 'No account limits yet'}</Label><Label color={t.textSecondary} size={13} lineHeight={20.8} style={{ maxWidth: 440 }}>Limits appear here once a signed-in agent reports its plan windows. Refresh to read them now.</Label></div> })
  if (tab === 'limits' && groups.length) {
    sections.push({ key: 'limits-heading', content: <Heading title="Account limits" detail={refreshing ? 'Updating…' : newest ? `Updated ${updatedAgo(newest, Date.now())}` : undefined} /> })
    if (forecastProviders(forecast).length || forecast?.use_before_reset?.length) sections.push({ key: 'forecast', content: <ForecastSection forecast={forecast} accounts={accounts} /> })
    if (machines.length > 1) sections.push({ key: 'machines', content: <div testId="usage-machines" style={{ ...row, flexWrap: 'wrap', gap: 16 }}>{machines.map(machine => <Label key={machine.machine_id} color={machine.stale ? t.warning : t.textSecondary} size={12}>{machine.stale ? `${machine.name} · last seen ${updatedAgo(machine.updated_at, Date.now()) ?? 'earlier'} (stale)` : `${machine.name} · live`}</Label>)}</div> })
    for (const group of groups) sections.push({ key: `limits-${group.kind}`, content: <div style={{ ...column, gap: 10 }}><div style={row}><ProviderMark kind={group.kind} size={14} /><Label color={t.textSecondary} size={12} weight={500}>{PROVIDER_NAMES[group.kind] ?? group.kind}</Label></div><div style={{ ...row, width: '100%', alignItems: 'stretch', flexWrap: 'wrap', gap: 14 }}>{group.cards.map(({ entry, account }) => <LimitCard key={entry.account_key ?? `${entry.provider}:${entry.instance ?? 'default'}`} entry={entry} account={account} showDefault={group.cards.length > 1} showMachine={machines.length > 1} play={entryMotion} onPooled={() => setDialog({ kind: 'pooled', entry })} onRedeem={() => setDialog({ kind: 'redeem', entry })} />)}</div></div> })
  }
  if (tab === 'limits') sections.push({ key: 'quota', content: <div style={{ ...column, gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>Quota sources</Label><Button testId="usage-quota-manage" variant="ghost" label="Manage" onClick={() => setDialog({ kind: 'quota' })}>Manage</Button></div>
    {quotaSources.length === 0 ? <Label color={t.textSecondary} size={12} lineHeight={18}>Extra limit windows from your own endpoint can join an account card.</Label> : quotaSources.map(source => <div key={source.id} style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
      <Label color={t.text} size={13}>{source.name}</Label>
      {source.ok ? <Label color={t.textSecondary} size={12}>{`Reading windows${source.updated_at ? ` · updated ${updatedAgo(source.updated_at, Date.now())}` : ''}`}</Label> : <Label color={t.red} size={12}>{source.error ?? 'Could not read this source.'}</Label>}
    </div>)}
  </div> })
  if (tab === 'usage' && loading && !stats) sections.push({ key: 'loading', content: <div role="status" style={{ ...column, gap: 16 }}><Label color={t.textSecondary} size={12}>Loading usage…</Label><div style={{ height: 150, borderRadius: 10, backgroundColor: t.buttonSecondary }} /></div> })
  if (tab === 'usage' && error) sections.push({ key: 'error', content: <div role="alert" style={{ ...column, gap: 10 }}><ProblemLine error={error} action={data ? 'refresh usage' : 'load usage'} retry={refreshAll} testId="usage-problem" />{data && <Label color={t.textSecondary}>Showing the last loaded totals.</Label>}</div> })
  if (tab === 'usage' && stats) {
    const total = stats.summary.total
    sections.push({ key: 'stats', content: <div testId="usage-stats" style={{ ...row, width: '100%', alignItems: 'flex-start', gap: 24, paddingTop: 8, paddingBottom: 26, borderBottomWidth: 1, borderColor: t.border }}>
      <Stat salt={statSalt.current} label="Reported cost" value={total.unpriced && total.cost_usd === 0 && !total.cost_estimated ? '—' : usd(total.cost_usd)} note={total.unpriced && total.cost_usd === 0 && !total.cost_estimated ? 'No price known yet — set one under Prices' : total.unpriced ? 'Known amount only; some models have no price yet' : total.cost_estimated ? 'Includes API-equivalent estimates from your prices' : 'Pay-as-you-go equivalent, not your bill'} />
      <Stat salt={statSalt.current} label="Input + output tokens" value={tokensText(total, tokens)} note={total.unmeasured_turns ? total.unmeasured_turns >= total.turns ? 'No turn in this period reported its usage' : `${tokens(total.usage.input_tokens)} input · ${tokens(total.usage.output_tokens)} output · ${total.unmeasured_turns.toLocaleString()} ${total.unmeasured_turns === 1 ? 'turn' : 'turns'} without usage left out` : `${tokens(total.usage.input_tokens)} input · ${tokens(total.usage.output_tokens)} output`} />
      <Stat salt={statSalt.current} label="Completed turns" value={total.turns.toLocaleString()} note={`${tokens(total.usage.cache_read_tokens)} cache read · ${tokens(total.usage.cache_write_tokens)} cache write`} />
    </div> })
  }
  if (tab === 'usage' && data) {
    const total = data.summary.total
    sections.push({ key: 'plan', content: <PlanValue cost={total.cost_usd} period={period} /> })
    sections.push({ key: 'chart', content: rows.length ? <div style={{ ...column, gap: 10 }}>
      <Heading title="Daily activity" detail={activeDay ?? `${period === '7' ? 'Last 7 days' : 'Last 30 days'} · UTC`} />
      <div testId="usage-chart" style={{ ...row, alignItems: 'flex-end', gap: 5, height: 126, marginTop:10, paddingTop: 8, borderBottomWidth: 1, borderColor: t.border }}>
        {chart.map((d, i) => {
          const height = Math.max(2, d.n / chartMax * 118)
          const play = entryMotion && !entryPlayed
          return <div key={d.key} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}><Tip label={`${dayLabel(d.key)}: ${d.n.toLocaleString()} input and output tokens`}><div tabIndex={0} testId={`usage-bar-${i}`} onMouseEnter={() => setActiveDay(`${dayLabel(d.key)} · ${tokens(d.n)} tokens`)} onMouseLeave={() => setActiveDay(null)} style={{ ...column, justifyContent: 'flex-end', height: 118, width: '100%' }}>
            <DayBar height={height} faint={!d.n} play={play} instant={keyedPeriod.current} index={i} color={t.text} />
          </div></Tip></div>
        })}
      </div>
      <div style={{ ...row, justifyContent: 'space-between' }}>{[chart[0], chart[Math.floor(chart.length / 2)], chart[chart.length - 1]].map(d => <Label key={d!.key} color={t.textSecondary} size={11}>{dayLabel(d!.key)}</Label>)}</div>
    </div> : <div style={{ ...column, gap: 10, paddingTop:30, paddingBottom:30, alignItems:'flex-start' }}><Label color={t.text}>No usage in this period</Label><Label color={t.textSecondary} size={13} lineHeight={20.8} style={{maxWidth:440}}>Usage appears here after an agent finishes a turn on this machine. Try a longer period to see earlier activity.</Label>{period !== 'all' && <Button onClick={() => changePeriod('all')}>Show all time</Button>}</div> })
    if (rows.length && data.hours) sections.push({ key: 'hours', content: <ActiveHours rows={data.hours.rows} days={period === '7' ? 7 : 30} now={data.now} /> })
    sections.push({ key: 'breakdown', content: <Rise kind="pane" play={panePlay}><div style={{ ...column, gap: 20, paddingBottom:12 }}><Heading title="Breakdown" />{rows.length>0&&<div style={{ ...row, width: '100%', gap: 0 }}>{[group === 'provider' ? 'Agent' : group === 'model' ? 'Model' : group === 'project' ? 'Project' : 'Day (UTC)', 'Turns', 'Tokens', 'Cost'].map((s, i) => <Label key={s} color={t.textSecondary} size={11} style={{ width: i === 0 ? '50%' : '16.666%', textAlign: i ? 'right' : 'left' }}>{s}</Label>)}</div>}</div></Rise> })
    for (const r of rows) sections.push({ key: `row-${r.key}`, content: <Rise kind="pane" play={panePlay}><div style={{ ...row, width: '100%', gap: 0, paddingTop: 16, paddingBottom: 16, borderTopWidth: 1, borderColor: t.border }}>
      <div style={{ ...column, width: '50%', gap: 10 }}><div style={row}>{group === 'provider' && <ProviderMark kind={r.key} size={14} />}<Label color={t.text} size={13} truncate>{group === 'provider' ? PROVIDER_NAMES[r.key] ?? r.key : group === 'day' ? dayLabel(r.key, true) : group === 'project' && r.key === 'unknown' ? 'Unknown project' : r.key === '(default)' ? 'Default model' : r.key}</Label>{group === 'model' && r.unpriced && <Button testId={`usage-set-price-${r.key}`} variant="ghost" label="Set price" onClick={() => setDialog({ kind: 'pricing', model: r.key })}>Set price</Button>}</div><div style={{ height: 3, maxWidth: 240, backgroundColor: t.buttonSecondary, borderRadius: 2 }}><div style={{ width: `${count(r) / max * 100}%`, height: 3, backgroundColor: ink(t, .5), borderRadius: 2 }} /></div></div>
      <Label color={t.text} size={13} style={{ width: '16.666%', textAlign: 'right' }}>{r.turns.toLocaleString()}</Label>
      <Label color={(r.unmeasured_turns ?? 0) >= r.turns && r.turns > 0 ? t.textSecondary : t.text} size={13} style={{ width: '16.666%', textAlign: 'right' }}>{tokensText(r, tokens)}</Label>
      <div style={{ ...row, width: '16.666%', justifyContent: 'flex-end', gap: 6 }}>{r.unpriced && r.cost_usd === 0 && !r.cost_estimated ? <Label color={t.warning} size={13}>No price</Label> : <><Label color={t.text} size={13}>{usd(r.cost_usd)}</Label>{r.cost_estimated && <Label color={t.textSecondary} size={11}>est.</Label>}{r.unpriced && <Label color={t.warning} size={11}>unpriced</Label>}</>}</div>
    </div></Rise> })
    sections.push({ key: 'note', content: <Label color={t.textSecondary} size={12} lineHeight={19}>Turns recorded by your Koko machines, pooled. An away machine contributes its last reading and is named stale above, never counted as zero. Cost is each agent's own figure unless you set a price — on a subscription (Claude, Codex) it's the pay-as-you-go equivalent, not your actual bill. Codex turns that report no cost are priced from the model's list rate when known; agents with neither are marked unpriced. Cache tokens count toward cost but are listed separately. Turns whose agent reported no usage are counted as turns and shown as unknown, never as zero tokens.</Label> })
  }
  const lastSection = sections[sections.length - 1]!.key
  const dialogName = dialog && (dialog.kind === 'pooled' || dialog.kind === 'redeem') ? accountFor(dialog.entry)?.name ?? dialog.entry.account_key?.split(':').slice(1).join(':') ?? 'CLI account' : ''
  return <div testId="page-usage" style={{ ...column, flexGrow: 1, minHeight: 0 }}><virtual-list testId="usage-scroll" style={{ flexGrow: 1, minHeight: 0 }} estimatedItemHeight={140}>{sections.map(({ key, content }) => <div key={key} style={{ ...row, width: '100%', justifyContent: 'center', paddingLeft: 40, paddingRight: 40, paddingTop: key === 'toolbar' ? 26 : key.startsWith('row-') ? 0 : 28, paddingBottom: key === lastSection ? 64 : 0 }}><div style={{ ...column, flexGrow: 1, flexBasis: 0, width: '100%', maxWidth: 960 }}>{content}</div></div>)}</virtual-list>
    {dialog?.kind === 'pooled' && <PooledDialog entry={dialog.entry} accountName={dialogName} machines={machines} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'redeem' && <RedeemDialog entry={dialog.entry} accountName={dialogName} onDone={refreshAll} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'pricing' && <PricingDialog focusModel={dialog.model} models={group === 'model' ? rows.filter(r => r.unpriced).map(r => r.key) : []} onSaved={() => refresh(n => n + 1)} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'quota' && <QuotaSourcesDialog onChanged={() => refetchPooled(n => n + 1)} onClose={() => setDialog(null)} />}
  </div>
}

function Heading({ title, detail }: { title: string; detail?: string }) { const t = useTheme(); return <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>{title}</Label>{detail && <Label color={t.textSecondary} size={12}>{detail}</Label>}</div> }
/** A headline number. When the range changes by pointer the old figure leaves while the new one rises in (`Swap kind="text"`); `salt` changes for a keyboard change, which remounts the swap and shows the figure at once. */
function Stat({ label, value, note, salt }: { label: string; value: string; note: string; salt: number }) { const t = useTheme(); return <div style={{ ...column, flexBasis: 0, flexGrow: 1, gap: 8 }}><Label color={t.textSecondary} size={12} lineHeight={18}>{label}</Label><SwapOnChange key={salt} active={value} style={{ justifyContent: 'flex-start' }}><Label color={t.text} size={34} lineHeight={40.8} weight={500}>{value}</Label></SwapOnChange><Label color={t.textSecondary} size={12} lineHeight={18}>{note}</Label></div> }
function LimitCard({ entry, account, showDefault, showMachine, play, onPooled, onRedeem }: { entry: ProviderLimits; account?: AccountSummary; showDefault: boolean; showMachine: boolean; /** The bars grow in when the page was opened by pointer. */ play: boolean; onPooled: () => void; onRedeem: () => void }) {
  const t = useTheme(); const now = Date.now(); const signIn = resolveAction(staleFix(entry), {}, 'usage-sign-in')
  const fillMode = useLimitFillMode()
  const pooled = (entry.pooled_from?.length ?? 0) > 1
  const title = account?.name ?? entry.account_key?.split(':').slice(1).join(':') ?? 'CLI account'
  return <div style={{ ...column, flexBasis: 248, flexGrow: 1, gap: 16, padding: 16, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}><div style={row}><ProviderMark kind={entry.provider} size={20} /><Label color={t.text} size={13} weight={500} style={{ flexGrow: 1 }} truncate>{title}</Label>{showDefault && account?.is_default && <Label color={t.textSecondary} size={11}>Default</Label>}<Label color={t.textSecondary} size={12}>{entry.plan ?? account?.identity?.plan ?? ''}</Label></div>{entry.limits.map((limit, i) => {
    const used = limitUsed(limit, now); const pace = limitPace(limit, now); const reset = resetIn(limit.resets_at, now)
    const fill = limitFillPercent(used, fillMode)
    return <div key={i} style={{ ...column, gap: 7 }}><div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={12}>{limitLabel(limit, entry.provider)}</Label><Label color={t.textSecondary} size={12}>{limitUsageLabel(limit, now)}</Label></div>{used !== null && fill !== null && <div role="meter" aria-label={limitLabel(limit, entry.provider)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill)} aria-valuetext={limitUsageScreenReaderText(limit, now)} style={{ position: 'relative', height: 4, backgroundColor: ink(t, .1), borderRadius: 2 }}><LimitFill fill={fill} play={play} color={limitTone(used) === 'critical' ? t.red : limitTone(used) === 'warning' ? t.warning : ink(t, .65)} />{pace && <div style={{ position: 'absolute', left: 0, top: -3, height: 10, width: `${limitPaceTickPercent(pace.evenLeft, fillMode)}%`, borderRightWidth: 1, borderColor: ink(t, .45) }} />}</div>}{reset !== null && <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.textSecondary} size={11}>{reset}</Label>{pace && <Label color={pace.short ? t.warning : t.textSecondary} size={11}>{pace.label}</Label>}</div>}</div>
  })}{entry.reset_credits && entry.reset_credits.available > 0 && <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.textSecondary} size={12}>{`${entry.reset_credits.available} reset ${entry.reset_credits.available === 1 ? 'credit' : 'credits'}`}</Label>{entry.reset_credits.redeemable && <Button testId={`usage-redeem-${entry.instance ?? 'default'}`} variant="ghost" label="Use reset" onClick={onRedeem}>Use reset</Button>}</div>}
  {staleCaption(entry, now) && <Label color={t.textSecondary} size={11}>{staleCaption(entry, now)}</Label>}
  {pooled ? <div testId={`usage-pooled-${entry.instance ?? 'default'}`} onClick={onPooled} style={{ alignSelf: 'flex-start', cursor: 'pointer' }}><Label color={t.text} size={12} weight={500}>{`Pooled · ${entry.pooled_from!.length} machines`}</Label></div> : showMachine && entry.machine_name ? <Label color={t.textSecondary} size={11}>{`On ${entry.machine_name}`}</Label> : null}
  {signIn && <div testId={signIn.testId} onClick={signIn.onClick} style={{ alignSelf: 'flex-start', cursor: 'pointer' }}><Label color={t.text} size={12} weight={500}>{signIn.label}</Label></div>}</div>
}

const storedPlan = Number(load('usage.plan-cost', null))
let planCost: number | null = Number.isFinite(storedPlan) && storedPlan > 0 ? storedPlan : null
function PlanValue({ cost, period }: { cost: number; period: Period }) {
  const t = useTheme(); const [error, setError] = useState<string | null>(null); const [monthly, setMonthly] = useState(planCost); const [edit, setEdit] = useState(false); const [draft, setDraft] = useState('')
  const periodCost = monthly && period !== 'all' ? monthly * Number(period) / 30 : null
  const multiple = periodCost ? cost / periodCost : null
  const periodLabel = period === '7' ? 'in the last 7 days' : period === '30' ? 'this month' : 'so far'
  const save = () => { const n = Number(draft); const next = Number.isFinite(n) && n > 0 ? n : null; try { savePreference('usage.plan-cost', next); planCost = next; setMonthly(next); setEdit(false); setError(null) } catch { setError('Unable to save plan cost. Check your local preferences folder and try again.') } }
  return <div style={{ ...column, gap: 8, padding: 18, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}><div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={13} weight={600}>Subscription value</Label>{edit ? <div style={row}><TextField label="Monthly plan cost" testId="usage-plan-input" autoFocus value={draft} onChange={v => setDraft(v.replace(/[^0-9.]/g, ''))} onSubmit={save} onKeyDown={e => { if (e.key === 'escape') setEdit(false) }} placeholder="200" width={96} /><Button variant="primary" onClick={save}>Save</Button></div> : <Button testId="usage-plan-edit" variant={monthly ? 'secondary' : 'primary'} onClick={() => { setDraft(monthly ? String(monthly) : ''); setEdit(true) }}>{monthly ? `$${monthly}/mo` : 'Set plan cost'}</Button>}</div>{error && <Label color={t.red} size={12}>{error}</Label>}{multiple !== null && <Label color={t.text} size={42} weight={600}>{`${multiple >= 10 ? Math.round(multiple).toLocaleString() : multiple.toFixed(1)}×`}</Label>}<Label color={t.textSecondary} size={12} lineHeight={19} style={{maxWidth:480}}>{multiple !== null ? `You ran ${usd(cost)} of pay-as-you-go compute on ${usd(periodCost!)} of subscription ${periodLabel}.` : monthly ? `${usd(cost)} of pay-as-you-go compute on your subscription ${periodLabel}. Pick a 7- or 30-day period to see your value multiple.` : 'Add your total plan cost per month to see how much pay-as-you-go compute your flat fee actually covers.'}</Label></div>
}

/**
 * One bar of the daily chart. The bar is a full-height block under an `overflow: hidden` track, raised to its height by a paint-only
 * translation (`MeterFill axis="y"`'s technique, here with a flexible width): the 30 bars no longer re-lay out the page every frame.
 * On the first load by pointer the bars grow in from empty, the first five 25 ms apart; later period and group switches retarget in place.
 */
const CHART = 118
function DayBar({ height, faint, play, instant, index, color }: { height: number; faint: boolean; play: boolean; instant: boolean; index: number; color: string }) {
  const [grow] = useState(play && !REDUCED_MOTION)
  const opacity = faint ? .12 : .65
  const box = { width: '100%', borderTopLeftRadius: 3, borderTopRightRadius: 3, backgroundColor: color, hover: { opacity: 1 } } as const
  if (!PATCHED_NATIVE) return <div style={{ ...box, height, opacity }} />
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: CHART, overflow: 'hidden' }}>
      <div
        paintTransform={{
          initial: grow ? { translateY: CHART - 2, opacity: 0 } : false,
          animate: { translateY: CHART - height, opacity: 1 },
          transition: { duration: REDUCED_MOTION || instant ? 0 : DURATION.slow, delay: grow ? Math.min(index, 4) * 0.025 : 0, ease: [...EASE.out] },
        }}
        style={{ ...box, height: CHART, flexShrink: 0, opacity }}
      />
    </div>
  )
}
