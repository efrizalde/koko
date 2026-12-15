import { PROVIDER_DISPLAY_NAME, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { useSettings, updateSettings } from '../settings/store.ts'
import { N } from '../nav/glyphs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { resolveAction } from '../problems/actions.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { tokens, usd } from '@/lib/format'
import { PROVIDER_NAMES, limitFillPercent, limitLabel, limitPace, limitPaceTickPercent, limitUsageLabel, limitUsageScreenReaderText, limitUsed, limitTone, resetIn, staleCaption, staleFix, updatedAgo, type LimitFillMode } from '@/lib/providerUsage'
import { setLimitFillMode, useLimitFillMode } from './fillMode.ts'
import { takeUsageAnchor } from './accounts.ts'
import { accountsOfKind, limitsForAccount } from '@/lib/accountUi'
import type { AccountSummary, MachineUsageStatus, QuotaForecast, QuotaSourceStatus, UsageLimitsResult, UsageGroup, UsageRow, UsageSummaryResult, ProviderLimits } from '../../../../packages/koko-client/src/types.ts'
import { PooledDialog, PricingDialog, QuotaSourcesDialog, RedeemDialog } from './PooledDialogs.tsx'
import { ForecastSection } from './Forecast.tsx'
import { ActiveHours } from './ActiveHours.tsx'
import { ActivityChart, dollars, providerColor, providerName } from './ActivityChart.tsx'
import { amount, cached, combine, missing, PERIODS, rangeStart, type Metric, type Period } from './activity.ts'
import { forecastProviders } from '../../../../packages/koko-client/src/quotaForecast.ts'
import { getClient, useApp } from '../state.ts'
import { askLimits } from '../nav/live.ts'
import { getNav, setNav, useNav } from '../nav/store.ts'
import { Menu, MenuItem, Tip } from '../nav/overlay.tsx'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { LimitFill } from './AccountMark.tsx'
import { load, save as savePreference } from '../pulls/persist.ts'
import { column, row } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { TextField } from '../kit/Field.tsx'

const dayLabel = (key: string, year = false) => new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) })
const TRACKABLE = Object.keys(PROVIDER_DISPLAY_NAME) as ProviderKind[]
const ALL_TRACKED: ProviderKind[] = []
const TABS = [['usage', 'Usage'], ['limits', 'Limits']] as const
type Tab = typeof TABS[number][0]
const storedTab = load('usage.tab', null)
const defaultTab: Tab = storedTab === 'limits' ? 'limits' : 'usage'
type Loaded = { tracking: string; period: Period; group: UsageGroup; revision: number; summary: UsageSummaryResult; timeline: UsageRow[]; now: number }
const GROUPS = [{ value: 'provider', label: 'Agent' }, { value: 'model', label: 'Model' }, { value: 'project', label: 'Project' }, { value: 'day', label: 'Day' }]
const COLUMNS = ['Turns', 'Input', 'Output', 'Cached', 'Tokens', 'Cost']

function UsageLoading({ limits = false }: { limits?: boolean }) {
  const t = useTheme()
  return <div role="status" testId="usage-loading" style={{ ...column, gap: 18 }}>
    <Label color={t.textSecondary} size={12}>{limits ? 'Reading account limits…' : 'Loading usage…'}</Label>
    <div style={{ ...row, gap: 28, flexWrap: 'wrap' }}>
      <div style={{ ...column, width: 288, gap: 20 }}>
        <Skeleton width={164} height={36} />
        {[1, 2, 3].map(i => <div key={i} style={{ ...column, gap: 8 }}>
          <Skeleton height={16} /><Skeleton width="62%" height={12} />
        </div>)}
      </div>
      <div style={{ ...column, flexBasis: 360, flexGrow: 1, gap: 20 }}>
        <Skeleton height={20} width="45%" /><Skeleton height={184} />
      </div>
    </div>
  </div>
}

export function UsagePage() {
  const t = useTheme()
  const connection = useApp(s => s.status)
  const tab = useNav(s => s.usageTab ?? defaultTab)
  const [forecastOpen, setForecastOpen] = useState(false)
  const running = useApp(s => s.threads.filter(t => t.status === 'running').length)
  const limits = useNav(s => s.limits)
  const { settings, saving, error: settingsError } = useSettings()
  const excluded = settings?.usage?.untracked_providers ?? ALL_TRACKED
  const tracking = excluded.join(',')
  const toggle = (kind: ProviderKind) => {
    const next = excluded.includes(kind) ? excluded.filter(p => p !== kind) : [...excluded, kind]
    void updateSettings({ usage: { ...settings?.usage, untracked_providers: next } })
  }
  const fillMode = useLimitFillMode()
  const refreshing = useNav(s => s.limitsRefreshing.length > 0)
  const [accounts, setAccounts] = useState<AccountSummary[]>([])
  const [accountLimits, setAccountLimits] = useState<ProviderLimits[]>([])
  const [machines, setMachines] = useState<MachineUsageStatus[]>([])
  const [allSources, setQuotaSources] = useState<QuotaSourceStatus[]>([])
  const quotaSources = allSources.filter(s => !excluded.includes(s.provider))
  const [rawForecast, setForecast] = useState<QuotaForecast | undefined>(undefined)
  const forecast = rawForecast && { ...rawForecast,
    pools: rawForecast.pools.filter(p => !excluded.includes(p.provider)),
    headlines: rawForecast.headlines?.filter(p => !excluded.includes(p.provider)),
    use_before_reset: rawForecast.use_before_reset?.filter(p => !excluded.includes(p.provider)),
  }
  const [accountRevision, refreshAccounts] = useState(0)
  const [pooledRevision, refetchPooled] = useState(0)
  const [readingLimits, setReadingLimits] = useState(false)
  const [dialog, setDialog] = useState<{ kind: 'pooled'; entry: ProviderLimits } | { kind: 'redeem'; entry: ProviderLimits } | { kind: 'pricing'; model?: string } | { kind: 'quota' } | null>(null)
  useEffect(() => {
    const client = getClient()
    if (tab !== 'limits' || connection !== 'open' || !client) return
    let canceled = false
    // The changed event carries this machine's own reading; pooling happens on the daemon, so re-ask pooled (cached, never a forced re-read).
    setReadingLimits(true)
    const unsubscribe = client.onNotification('usage.limits.changed', () => { if (!canceled) refetchPooled(n => n + 1) })
    void client.call('providers.accounts.list', {}).then(r => { if (!canceled) setAccounts(r.accounts) }, () => {})
    void client.call('usage.limits', { cached: true, all_accounts: true, pooled: true, untracked_providers: excluded, ...(accountRevision > 0 ? { refresh: true } : {}) }).then(r => {
      if (canceled) return
      setAccountLimits(r.accounts ?? [])
      setMachines(r.machines ?? [])
      setQuotaSources(r.quota_sources ?? [])
      setForecast(r.forecast)
    }, () => {}).finally(() => { if (!canceled) setReadingLimits(false) })
    return () => { canceled = true; unsubscribe() }
  }, [connection, accountRevision, pooledRevision, tab, excluded])
  const accountFor = (entry: ProviderLimits) => accounts.find(a => a.key && entry.account_key && a.key === entry.account_key) ?? accounts.find(a => a.provider.kind === entry.provider && a.provider.instance === entry.instance)
  const groups = [...new Set([...limits.map(l => l.provider), ...accountLimits.map(l => l.provider)])].filter(kind => !excluded.includes(kind)).flatMap(kind => {
    const pooled = accountLimits.filter(entry => entry.provider === kind && entry.limits.length)
    const cards = pooled.length ? pooled.map(entry => ({ entry, account: accountFor(entry) })) : [{ entry: limits.find(l => l.provider === kind), account: accounts.find(a => a.provider.kind === kind) }].filter((c): c is { entry: ProviderLimits; account: AccountSummary | undefined } => !!c.entry?.limits.length)
    return cards.length ? [{ kind, cards }] : []
  })
  const newest = [...limits, ...accountLimits].filter(l => !excluded.includes(l.provider)).reduce<string | undefined>((last, entry) => entry.updated_at && (!last || entry.updated_at > last) ? entry.updated_at : last, undefined)
  useLayoutEffect(() => {
    if (takeUsageAnchor()) setNav({ usageTab: 'limits' })
  }, [])
  const changeTab = (next: Tab) => { setNav({ usageTab: next }); try { savePreference('usage.tab', next) } catch { /* the choice still holds for this run */ } }
  const [requestedPeriod, setPeriod] = useState<Period>('7')
  const [metric, setMetric] = useState<Metric>('cost')
  const [selected, setSelected] = useState('')
  const [requestedGroup, setGroup] = useState<UsageGroup>('provider')
  const [revision, refresh] = useState(0)
  const [previous, setLoaded] = useState<Loaded | null>(null)
  const loaded = previous?.tracking === tracking ? previous : null
  const [failure, setFailure] = useState<{ scope: string; error: Error } | null>(null)
  const [entryMotion] = useState(() => !getNav().keyboardNav)
  const previousRunning = useRef(running)
  useEffect(() => { if (running < previousRunning.current) refresh(n => n + 1); previousRunning.current = running }, [running])
  const scope = `${connection}:${requestedPeriod}:${requestedGroup}`
  useEffect(() => {
    if (connection !== 'open') { setLoaded(null); return }
    if (tab !== 'usage' || saving) return
    const period = requestedPeriod, group = requestedGroup
    let canceled = false
    const now = Date.now()
    const params = { since: rangeStart(period, now), pooled: true, split_by_provider: true, api_equivalent: true }
    const client = getClient()!
    const summary = client.call('usage.summary', { ...params, group_by: group })
    const timeline = period === '24h' ? client.call('usage.summary', { ...params, group_by: 'day_hour' })
      : group === 'day' ? summary : client.call('usage.summary', { ...params, group_by: 'day' })
    void Promise.all([summary, timeline]).then(([summary, timeline]) => {
      if (!canceled) { setLoaded({ tracking, period, group, revision, summary, timeline: timeline.rows, now }); setFailure(null) }
    }, e => { if (!canceled) setFailure({ scope, error: asError(e) }) })
    return () => { canceled = true }
  }, [scope, requestedPeriod, requestedGroup, revision, connection, tab, saving, tracking])
  // Keep the last complete frame until its replacement arrives. Never relabel old points or rows.
  const current = loaded?.period === requestedPeriod && loaded.group === requestedGroup
  const error = failure?.scope === scope ? failure.error : null
  const data = error && !current ? null : loaded
  const period = data?.period ?? requestedPeriod
  const group = data?.group ?? requestedGroup
  const loading = (!current || data?.revision !== revision) && !error
  // Old daemons return one aggregate series. Never infer a provider split from its share of the total.
  const providers = useMemo(() => loaded?.summary.rows[0]?.provider
    ? combine(loaded.summary.rows, '', r => r.provider!).sort((a, b) => amount(b, metric) - amount(a, metric))
    : [], [loaded, metric])
  const filtered = providers.find(p => p.key === selected)
  const provider = filtered?.key ?? ''
  const total = filtered ?? loaded?.summary.total
  const rows = useMemo(() => data ? combine(data.summary.rows, provider).sort((a, b) =>
    group === 'day' ? b.key.localeCompare(a.key) : amount(b, metric) - amount(a, metric) || b.turns - a.turns) : [], [data, provider, group, metric])
  const max = rows.reduce((n, r) => Math.max(n, amount(r, metric)), 0)
  const refreshAll = () => {
    if (tab === 'usage') refresh(n => n + 1)
    else { refreshAccounts(n => n + 1); askLimits(true) }
  }
  const sections: { key: string; content: ReactNode }[] = [
    { key: 'toolbar', content: <div style={{ ...row, justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
      {tab === 'usage' ? <div style={row}>
        <Menu testId="usage-period" trigger={() => <Button chevron>{PERIODS.find(p => p[0] === requestedPeriod)![1]}</Button>}>
          {PERIODS.map(([value, label]) => <MenuItem key={value} id={value} label={label} checked={requestedPeriod === value} testId={`usage-period-${value}`} onSelect={() => setPeriod(value)} />)}
        </Menu>
        {!!providers.length && <Menu testId="usage-provider" trigger={() => <Button chevron>{providerName(provider)}</Button>}>
          <MenuItem id="all" label="All providers" checked={!provider} testId="usage-provider-all" onSelect={() => setSelected('')} />
          {providers.map(p => <MenuItem key={p.key} id={p.key} iconNode={<ProviderMark kind={p.key} size={16} />} label={providerName(p.key)} checked={provider === p.key} testId={`usage-provider-${p.key}`} onSelect={() => setSelected(p.key)} />)}
        </Menu>}
      </div> : <div style={row}><Label color={t.textSecondary} size={12}>Limit bars fill by</Label><Segmented aria-label="Limit bars fill by" value={fillMode} options={[{ value: 'remaining', label: 'Remaining' }, { value: 'used', label: 'Used' }]} onChange={v => setLimitFillMode(v as LimitFillMode)} testId="usage-fill-mode" /></div>}
      <div style={{ ...row, gap: 8 }}>
        {tab === 'usage' && <Button testId="usage-prices" variant="ghost" label="Prices" onClick={() => setDialog({ kind: 'pricing' })}>Prices</Button>}
        <Tip label={tab === 'usage' ? 'Refresh usage' : 'Refresh limits'}><Button testId="usage-refresh" variant="ghost" icon={N.refresh} label="Refresh" busy={tab === 'usage' ? loading && !!data : refreshing} disabled={tab === 'usage' && loading} onClick={refreshAll} /></Tip>
        {tab === 'limits' && <Menu testId="tracking-menu" trigger={() => <Button chevron>Tracked providers</Button>}>
          {TRACKABLE.map(kind => <MenuItem key={kind} id={kind} testId={`tracking-${kind}`} iconNode={<ProviderMark kind={kind} size={16} />} label={PROVIDER_DISPLAY_NAME[kind]} checked={!excluded.includes(kind)} disabled={!settings} keepOpen onSelect={() => toggle(kind)} />)}
        </Menu>}
        <Segmented aria-label="Usage view" value={tab} options={TABS.map(([value, label]) => ({ value, label }))} onChange={v => changeTab(v as Tab)} testId="usage-tab" />
      </div>
    </div> },
  ]
  if (tab === 'limits' && settingsError) sections.push({ key: 'tracking-error', content: <Label color={t.red}>Could not save provider tracking. Try again.</Label> })
  if (tab === 'limits' && excluded.length === TRACKABLE.length) sections.push({ key: 'tracking-empty', content: <Label color={t.textSecondary}>Select a tracked provider to see its limits.</Label> })
  else if (tab === 'limits' && !groups.length) sections.push({ key: 'limits-empty', content: refreshing || readingLimits ? <UsageLoading limits /> : <div style={{ ...column, gap: 10, paddingTop: 30, paddingBottom: 30, alignItems: 'flex-start' }}><Label color={t.text}>No account limits yet</Label><Label color={t.textSecondary} size={13} lineHeight={20.8} style={{ maxWidth: 440 }}>Limits appear here once a signed-in agent reports its plan windows. Refresh to read them now.</Label></div> })
  if (tab === 'limits' && groups.length) {
    sections.push({ key: 'limits-heading', content: <Heading title="Account limits" detail={refreshing ? 'Updating…' : newest ? `Updated ${updatedAgo(newest, Date.now())}` : undefined} /> })
    if (machines.length > 1) sections.push({ key: 'machines', content: <div testId="usage-machines" style={{ ...row, flexWrap: 'wrap', gap: 16 }}>{machines.map(machine => <Label key={machine.machine_id} color={machine.stale ? t.warning : t.textSecondary} size={12}>{machine.stale ? `${machine.name} · last seen ${updatedAgo(machine.updated_at, Date.now()) ?? 'earlier'} (stale)` : `${machine.name} · live`}</Label>)}</div> })
    for (const group of groups) sections.push({ key: `limits-${group.kind}`, content: <div style={{ ...column, gap: 10 }}><div style={row}><ProviderMark kind={group.kind} size={14} /><Label color={t.textSecondary} size={12} weight={500}>{PROVIDER_NAMES[group.kind] ?? group.kind}</Label></div><div style={{ ...row, width: '100%', alignItems: 'stretch', flexWrap: 'wrap', gap: 14 }}>{group.cards.map(({ entry, account }) => <LimitCard key={entry.account_key ?? `${entry.provider}:${entry.instance ?? 'default'}`} entry={entry} account={account} showDefault={group.cards.length > 1} showMachine={machines.length > 1} play={entryMotion} onPooled={() => setDialog({ kind: 'pooled', entry })} onRedeem={() => setDialog({ kind: 'redeem', entry })} />)}</div></div> })
    if (forecastProviders(forecast).length || forecast?.use_before_reset?.length) sections.push({ key: 'forecast', content: <div style={{ ...column, gap: 10, alignItems: 'flex-start' }}>
      <Button variant="ghost" testId="usage-forecast-toggle" onClick={() => setForecastOpen(open => !open)}>{forecastOpen ? 'Hide cross-account forecast' : 'Show cross-account forecast'}</Button>
      {forecastOpen && <div style={{ width: '100%' }}><ForecastSection forecast={forecast} accounts={accounts} /></div>}
    </div> })
  }
  if (tab === 'limits') sections.push({ key: 'quota', content: <div style={{ ...column, gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>Quota sources</Label><Button testId="usage-quota-manage" variant="ghost" label="Manage" onClick={() => setDialog({ kind: 'quota' })}>Manage</Button></div>
    {quotaSources.length === 0 ? <Label color={t.textSecondary} size={12} lineHeight={18}>Extra limit windows from your own endpoint can join an account card.</Label> : quotaSources.map(source => <div key={source.id} style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
      <Label color={t.text} size={13}>{source.name}</Label>
      {source.ok ? <Label color={t.textSecondary} size={12}>{`Reading windows${source.updated_at ? ` · updated ${updatedAgo(source.updated_at, Date.now())}` : ''}`}</Label> : <Label color={t.red} size={12}>{source.error ?? 'Could not read this source.'}</Label>}
    </div>)}
  </div> })
  if (tab === 'usage' && loading && !data) sections.push({ key: 'loading', content: <UsageLoading /> })
  if (tab === 'usage' && error) sections.push({ key: 'error', content: <div role="alert" style={{ ...column, gap: 10 }}><ProblemLine error={error} action={data ? 'refresh usage' : 'load usage'} retry={refreshAll} testId="usage-problem" />{data && <Label color={t.textSecondary}>Showing the last loaded totals.</Label>}</div> })
  if (tab === 'usage' && data && total) {
    const tracked = TRACKABLE.filter(kind => !excluded.includes(kind))
    const empty = !rows.length && !total.turns
    const emptyTitle = period === 'all' ? 'No usage recorded yet' : period === '24h' ? 'No activity in the last 24 hours' : `No activity in the last ${period} days`
    const emptyMessage = empty ? <>
      <Label color={t.text} size={16} weight={600}>{tracked.length ? emptyTitle : 'Provider tracking is off'}</Label>
      <Label color={t.textSecondary} size={13} style={{ textAlign: 'center' }}>{!tracked.length ? 'Select a provider in Limits to track its usage.' : 'Usage appears here when a tracked provider finishes a turn.'}</Label>
      {tracked.length && period !== 'all' ? <Button size="sm" testId="usage-empty-all-time" onClick={() => setPeriod('all')}>View all time</Button> : null}
    </> : undefined
    sections.push({ key: 'chart', content: <ActivityChart emptyMessage={emptyMessage} timeline={data.timeline} providers={providers} period={period} now={data.now}
      total={total} metric={metric} onMetric={setMetric} provider={provider} onProvider={setSelected} /> })
    if (empty) sections.push({ key: 'tracking', content: <div style={{ ...column, gap: 14 }}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <Heading title="Tracked providers" detail={`${tracked.length} of ${TRACKABLE.length} selected`} />
        <Button size="sm" variant="ghost" testId="usage-empty-limits" onClick={() => changeTab('limits')}>Manage in Limits</Button>
      </div>
      {!!tracked.length && <div style={{ ...row, flexWrap: 'wrap', gap: 16 }}>{tracked.map(kind => <div key={kind} style={{ ...row, gap: 5 }}>
        <ProviderMark kind={kind} size={14} /><Label color={t.textSecondary} size={12}>{PROVIDER_DISPLAY_NAME[kind]}</Label>
      </div>)}</div>}
    </div> })
  }
  if (tab === 'usage' && data && total && rows.length) {
    sections.push({ key: 'breakdown', content: <div style={{ ...column, gap: 18, paddingBottom: 10 }}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <Heading title="Breakdown" />
        <Segmented size="sm" aria-label="Group by" value={requestedGroup} options={GROUPS} onChange={v => setGroup(v as UsageGroup)} testId="usage-group" />
      </div>
      <div style={{ ...row, gap: 0 }}>
        <Label color={t.textSecondary} size={11} style={{ width: '32%' }}>{group === 'day' ? 'Day (UTC)' : GROUPS.find(g => g.value === group)!.label}</Label>
        {COLUMNS.map(name => <Label key={name} color={t.textSecondary} size={11} style={{ width: name === 'Cost' ? '13%' : '11%', textAlign: 'right' }}>{name}</Label>)}
      </div>
    </div> })
    for (const r of rows) {
      const name = group === 'provider' ? providerName(r.key) : group === 'day' ? dayLabel(r.key, true) : group === 'project' && r.key === 'unknown' ? 'Unknown project' : r.key === '(default)' ? 'Default model' : r.key
      const noTokens = missing(r, 'tokens')
      const cost = missing(r, 'cost') ? '—' : `${r.cost_estimated ? '≈' : ''}${dollars(r.cost_usd)}${r.unpriced ? '+' : ''}`
      sections.push({ key: `row-${r.key}`, content: <div style={{ ...row, width: '100%', gap: 0, paddingTop: 13, paddingBottom: 13, borderTopWidth: 1, borderColor: t.border }}>
          <div style={{ ...column, width: '32%', gap: 7 }}>
            <div style={row}>
              {group === 'provider' && <ProviderMark kind={r.key} size={14} />}
              <Label color={t.text} size={13} truncate style={{ minWidth: 0, flexShrink: 1 }}>{name}</Label>
              {group === 'model' && r.unpriced && <Button testId={`usage-set-price-${r.key}`} size="sm" variant="ghost" accent onClick={() => setDialog({ kind: 'pricing', model: r.key })}>Set price</Button>}
            </div>
            {max > 0 && <div style={{ height: 3, width: '90%', backgroundColor: t.buttonSecondary, borderRadius: 2 }}>
              <div style={{ width: `${amount(r, metric) / max * 100}%`, height: 3, backgroundColor: group === 'provider' || provider ? providerColor(provider || r.key, t.variant === 'light') : t.link, borderRadius: 2 }} />
            </div>}
          </div>
          {[r.turns.toLocaleString(), tokens(r.usage.input_tokens), tokens(r.usage.output_tokens), tokens(cached(r)), tokens(amount(r, 'tokens'))].map((value, i) =>
            <Label key={COLUMNS[i]} color={noTokens && i ? t.textSecondary : t.text} size={13} style={{ width: '11%', textAlign: 'right' }}>{noTokens && i ? '—' : value}</Label>)}
          <Label color={r.unpriced ? t.warning : t.text} weight={500} size={13} style={{ width: '13%', textAlign: 'right' }}>{cost}</Label>
        </div> })
    }
    sections.push({ key: 'note', content: <Label color={t.textSecondary} size={12} lineHeight={19}>Tokens = input + output. Cached = reads + writes. ≈ includes estimates at standard API rates; + marks partial costs. Your prices override reported costs. Missing Pi prices use list rates. Antigravity default and Neon Orchestrator use Gemini 4 Neon as a reference, not an exact model split.</Label> })
  }
  if (tab === 'usage' && data && total && rows.length) {
    sections.push({ key: 'hours', content: <ActiveHours provider={provider} now={data.now} revision={data.revision} /> })
    if (rows.length && !provider && !missing(total, 'cost')) sections.push({ key: 'plan', content: <PlanValue cost={total.cost_usd} period={period} /> })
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
  const periodCost = monthly && period !== 'all' ? monthly * (period === '24h' ? 1 : Number(period)) / 30 : null
  const multiple = periodCost ? cost / periodCost : null
  const periodLabel = period === '24h' ? 'in the last 24 hours' : period === '7' ? 'in the last 7 days' : period === '30' ? 'in the last 30 days' : 'so far'
  const save = () => { const n = Number(draft); const next = Number.isFinite(n) && n > 0 ? n : null; try { savePreference('usage.plan-cost', next); planCost = next; setMonthly(next); setEdit(false); setError(null) } catch { setError('Unable to save plan cost. Check your local preferences folder and try again.') } }
  return <div style={{ ...column, gap: 8, padding: 18, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}><div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={13} weight={600}>Subscription value</Label>{edit ? <div style={row}><TextField label="Monthly plan cost" testId="usage-plan-input" autoFocus value={draft} onChange={v => setDraft(v.replace(/[^0-9.]/g, ''))} onSubmit={save} onKeyDown={e => { if (e.key === 'escape') setEdit(false) }} placeholder="200" width={96} /><Button variant="primary" onClick={save}>Save</Button></div> : <Button testId="usage-plan-edit" variant={monthly ? 'secondary' : 'primary'} onClick={() => { setDraft(monthly ? String(monthly) : ''); setEdit(true) }}>{monthly ? `$${monthly}/mo` : 'Set plan cost'}</Button>}</div>{error && <Label color={t.red} size={12}>{error}</Label>}{multiple !== null && <Label color={t.text} size={42} weight={600}>{`${multiple >= 10 ? Math.round(multiple).toLocaleString() : multiple.toFixed(1)}×`}</Label>}<Label color={t.textSecondary} size={12} lineHeight={19} style={{maxWidth:480}}>{multiple !== null ? `You ran ${usd(cost)} of pay-as-you-go compute on ${usd(periodCost!)} of subscription ${periodLabel}.` : monthly ? `${usd(cost)} of pay-as-you-go compute on your subscription ${periodLabel}. Pick a 7- or 30-day period to see your value multiple.` : 'Add your total plan cost per month to see how much pay-as-you-go compute your flat fee actually covers.'}</Label></div>
}
