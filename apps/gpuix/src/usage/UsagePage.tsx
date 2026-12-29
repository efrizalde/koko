import { Working } from '../kit/Working.tsx'
import { PROVIDER_DISPLAY_NAME, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { useSettings, updateSettings } from '../settings/store.ts'
import { N } from '../nav/glyphs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { resolveAction } from '../problems/actions.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { tokens, usd } from '@/lib/format'
import { PROVIDER_NAMES, limitFillPercent, limitLabel, limitPace, limitPaceTickPercent, limitUsageLabel, limitUsageScreenReaderText, limitUsed, limitTone, resetLabel, staleCaption, staleFix, updatedAgo, type LimitFillMode } from '@/lib/providerUsage'
import { setLimitFillMode, useLimitFillMode } from './fillMode.ts'
import { takeUsageAnchor } from './accounts.ts'
import { accountsOfKind, limitsForAccount } from '@/lib/accountUi'
import type { AccountSummary, MachineUsageStatus, QuotaForecast, QuotaSourceStatus, UsageLimitsResult, UsageGroup, UsageRow, UsageSummaryResult, ProviderLimits } from '../../../../packages/koko-client/src/types.ts'
import { PooledDialog, PricingDialog, QuotaSourcesDialog, RedeemDialog } from './PooledDialogs.tsx'
import { ForecastSection } from './Forecast.tsx'
import { ActiveHours } from './ActiveHours.tsx'
import { ActivityChart, dollars, providerColor, providerName } from './ActivityChart.tsx'
import { UsageProfile } from './UsageProfile.tsx'
import { amount, combine, inputTokens, missing, PERIODS, rangeStart, type Metric, type Period } from './activity.ts'
import { usageSpoken } from './usageSpoken.ts'
import { cleanPrices, combinedMultiple, effectivePrice, knownPlanPrice, migrateLegacy, periodCost, valueMultiple, type PlanPrices } from './planValue.ts'
import { forecastProviders } from '../../../../packages/koko-client/src/quotaForecast.ts'
import { unreadableTurnsLine } from '../../../../packages/koko-client/src/usageUnreadable.ts'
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
import { A } from '../motion/actionGlyphs.ts'

const dayLabel = (key: string, year = false) => new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) })
const TRACKABLE = Object.keys(PROVIDER_DISPLAY_NAME) as ProviderKind[]
const ALL_TRACKED: ProviderKind[] = []
const TABS = [['usage', 'Usage'], ['limits', 'Limits']] as const
type Tab = typeof TABS[number][0]
const storedTab = load('usage.tab', null)
const defaultTab: Tab = storedTab === 'limits' ? 'limits' : 'usage'
type Loaded = { period: Period; group: UsageGroup; revision: number; summary: UsageSummaryResult; timeline: UsageRow[]; now: number }
const GROUPS = [{ value: 'provider', label: 'Agent' }, { value: 'model', label: 'Model' }, { value: 'project', label: 'Project' }, { value: 'day', label: 'Day' }]
const COLUMNS = ['Turns', 'Input', 'Output', 'Cached', 'Tokens', 'Cost']

function UsageLoading({ limits = false }: { limits?: boolean }) {
  return <div role="status" testId="usage-loading" style={{ ...column, gap: 18 }}>
    <Working size={12} label={limits ? 'Reading account limits' : 'Loading usage'} />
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
  const { settings, error: settingsError } = useSettings()
  const excluded = settings?.usage?.untracked_providers ?? ALL_TRACKED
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
    void client.call('usage.limits', { cached: true, all_accounts: true, pooled: true, untracked_providers: excluded }).then(r => {
      if (canceled) return
      setAccountLimits(r.accounts ?? [])
      setMachines(r.machines ?? [])
      setQuotaSources(r.quota_sources ?? [])
      setForecast(r.forecast)
    }, () => {}).finally(() => { if (!canceled) setReadingLimits(false) })
    return () => { canceled = true; unsubscribe() }
  }, [connection, pooledRevision, tab, excluded])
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
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failure, setFailure] = useState<{ scope: string; error: Error } | null>(null)
  const [entryMotion] = useState(() => !getNav().keyboardNav)
  const previousRunning = useRef(running)
  useEffect(() => { if (running < previousRunning.current) refresh(n => n + 1); previousRunning.current = running }, [running])
  const scope = `${connection}:${requestedPeriod}:${requestedGroup}`
  useEffect(() => {
    if (connection !== 'open') { setLoaded(null); return }
    if (tab !== 'usage') return
    const period = requestedPeriod, group = requestedGroup
    let canceled = false
    const now = Date.now()
    const params = { since: rangeStart(period, now), pooled: true, split_by_provider: true, api_equivalent: true }
    const client = getClient()!
    const summary = client.call('usage.summary', { ...params, group_by: group })
    const timeline = period === '24h' ? client.call('usage.summary', { ...params, group_by: 'day_hour' })
      : group === 'day' ? summary : client.call('usage.summary', { ...params, group_by: 'day' })
    void Promise.all([summary, timeline]).then(([summary, timeline]) => {
      if (!canceled) { setLoaded({ period, group, revision, summary, timeline: timeline.rows, now }); setFailure(null) }
    }, e => { if (!canceled) setFailure({ scope, error: asError(e) }) })
    return () => { canceled = true }
  }, [scope, requestedPeriod, requestedGroup, revision, connection, tab])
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
  const periodPhrase = period === 'all' ? 'all time' : period === '24h' ? 'in the last 24 hours' : `in the last ${period} days`
  const spoken = tab === 'usage' ? usageSpoken({
    narrowed: !!provider || requestedPeriod !== '7' || requestedGroup !== 'provider',
    loading, hasData: !!data, failed: !!error,
    turns: data && total ? total.turns : null, rows: rows.length, group,
    periodPhrase, providerName: provider ? providerName(provider) : '',
    emptyText: provider
      ? period === 'all' ? `No ${providerName(provider)} usage recorded yet` : `No ${providerName(provider)} activity ${periodPhrase}`
      : period === 'all' ? 'No usage recorded yet' : period === '24h' ? 'No activity in the last 24 hours' : `No activity in the last ${period} days`,
  }) : ''
  const refreshAll = () => {
    if (tab === 'usage') refresh(n => n + 1)
    else { askLimits(true, { allAccounts: true }); refetchPooled(n => n + 1) }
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
        <Tip label={tab === 'usage' ? 'Refresh usage' : 'Refresh limits'}><Button testId="usage-refresh" variant="ghost" icon={A.refreshUsage} label="Refresh" busy={tab === 'usage' ? loading && !!data : refreshing} disabled={tab === 'usage' && loading} onClick={refreshAll} /></Tip>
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
    const empty = !rows.length && !total.turns
    const emptyTitle = period === 'all' ? 'No usage recorded yet' : period === '24h' ? 'No activity in the last 24 hours' : `No activity in the last ${period} days`
    const emptyMessage = empty ? <>
      <Label color={t.text} size={16} weight={600}>{emptyTitle}</Label>
      <Label color={t.textSecondary} size={13} style={{ textAlign: 'center' }}>Usage appears here when a provider finishes a turn.</Label>
      {period !== 'all' ? <Button size="sm" testId="usage-empty-all-time" onClick={() => setPeriod('all')}>View all time</Button> : null}
    </> : undefined
    sections.push({ key: 'chart', content: <ActivityChart emptyMessage={emptyMessage} timeline={data.timeline} providers={providers} period={period} now={data.now}
      total={total} metric={metric} onMetric={setMetric} provider={provider} onProvider={setSelected} /> })
    const unreadable = unreadableTurnsLine(data.summary.unreadable_turns)
    if (unreadable) sections.push({ key: 'unreadable', content: <div testId="usage-unreadable"><Label color={t.textSecondary} size={12} lineHeight={19}>{unreadable}</Label></div> })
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
          {[r.turns.toLocaleString(), tokens(inputTokens(r)), tokens(r.usage.output_tokens), tokens(r.usage.cache_read_tokens), tokens(amount(r, 'tokens'))].map((value, i) =>
            <Label key={COLUMNS[i]} color={noTokens && i ? t.textSecondary : t.text} size={13} style={{ width: '11%', textAlign: 'right' }}>{noTokens && i ? '—' : value}</Label>)}
          <Label color={r.unpriced ? t.warning : t.text} weight={500} size={13} style={{ width: '13%', textAlign: 'right' }}>{cost}</Label>
        </div> })
    }
    sections.push({ key: 'note', content: <Label color={t.textSecondary} size={12} lineHeight={19}>Tokens = input + output + cached. Input includes cache writes. Cached shows reads only. ≈ includes estimates at standard API rates; + marks partial costs. Cache writes recorded before the one-hour split price at the 5-minute rate. Fast turns show as (fast) and estimate at standard rates. Your prices override reported costs. Missing Pi prices use list rates. Antigravity default and Neon Orchestrator use Gemini 4 Neon as a reference, not an exact model split.{total.cache_saved_usd ? ` Cache reads saved ≈${dollars(total.cache_saved_usd)} against the full input price.` : ''}</Label> })
  }
  if (tab === 'usage' && data && total && rows.length) {
    sections.push({ key: 'profile', content: <UsageProfile period={period} provider={provider} now={data.now} revision={data.revision} providerName={providerName} /> })
    sections.push({ key: 'hours', content: <ActiveHours provider={provider} now={data.now} revision={data.revision} /> })
    if (rows.length && !provider && !missing(total, 'cost')) sections.push({ key: 'plan', content: <PlanValue period={period} plans={Object.fromEntries(limits.filter(l => l.plan).map(l => [l.provider, l.plan!]))} agents={providers.some(p => p.turns > 0) ? providers.filter(p => p.turns > 0).map(p => ({ key: p.key, cost: p.cost_usd })) : [{ key: 'all', cost: total.cost_usd }]} /> })
  }
  const lastSection = sections[sections.length - 1]!.key
  const dialogName = dialog && (dialog.kind === 'pooled' || dialog.kind === 'redeem') ? accountFor(dialog.entry)?.name ?? dialog.entry.account_key?.split(':').slice(1).join(':') ?? 'CLI account' : ''
  return <div testId="page-usage" style={{ ...column, flexGrow: 1, minHeight: 0, position: 'relative' }}>
    <div testId="usage-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <virtual-list testId="usage-scroll" style={{ flexGrow: 1, minHeight: 0 }} estimatedItemHeight={140}>{sections.map(({ key, content }) => <div key={key} style={{ ...row, width: '100%', justifyContent: 'center', paddingLeft: 40, paddingRight: 40, paddingTop: key === 'toolbar' ? 26 : key.startsWith('row-') ? 0 : 28, paddingBottom: key === lastSection ? 64 : 0 }}><div style={{ ...column, flexGrow: 1, flexBasis: 0, width: '100%', maxWidth: 960 }}>{content}</div></div>)}</virtual-list>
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
  return <div style={{ ...column, flexBasis: 248, flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 16, padding: 16, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}><div style={row}><ProviderMark kind={entry.provider} size={20} /><Label color={t.text} size={13} weight={500} style={{ flexGrow: 1, minWidth: 0 }} truncate>{title}</Label>{showDefault && account?.is_default && <Label color={t.textSecondary} size={11}>Default</Label>}<Label color={t.textSecondary} size={12}>{entry.plan ?? account?.identity?.plan ?? ''}</Label></div>{entry.limits.map((limit, i) => {
    const used = limitUsed(limit, now); const pace = limitPace(limit, now); const reset = resetLabel(limit, now)
    const fill = limitFillPercent(used, fillMode)
    return <div key={i} style={{ ...column, gap: 7 }}><div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={12}>{limitLabel(limit)}</Label><Label color={t.textSecondary} size={12}>{limitUsageLabel(limit, now)}</Label></div>{used !== null && fill !== null && <div role="meter" aria-label={limitLabel(limit)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill)} aria-valuetext={limitUsageScreenReaderText(limit, now)} style={{ position: 'relative', height: 4, backgroundColor: ink(t, .1), borderRadius: 2 }}><LimitFill fill={fill} play={play} color={limitTone(used) === 'critical' ? t.red : limitTone(used) === 'warning' ? t.warning : ink(t, .65)} />{pace && <div style={{ position: 'absolute', left: 0, top: -3, height: 10, width: `${limitPaceTickPercent(pace.evenLeft, fillMode)}%`, borderRightWidth: 1, borderColor: ink(t, .45) }} />}</div>}{reset !== null && <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.textSecondary} size={11}>{reset}</Label>{pace && <Label color={pace.short ? t.warning : t.textSecondary} size={11}>{pace.label}</Label>}</div>}</div>
  })}{entry.reset_credits && entry.reset_credits.available > 0 && <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.textSecondary} size={12}>{`${entry.reset_credits.available} reset ${entry.reset_credits.available === 1 ? 'credit' : 'credits'}`}</Label>{entry.reset_credits.redeemable && <Button testId={`usage-redeem-${entry.instance ?? 'default'}`} variant="ghost" label="Use reset" onClick={onRedeem}>Use reset</Button>}</div>}
  {staleCaption(entry, now) && <Label color={t.textSecondary} size={11}>{staleCaption(entry, now)}</Label>}
  {pooled ? <div testId={`usage-pooled-${entry.instance ?? 'default'}`} onClick={onPooled} style={{ alignSelf: 'flex-start', cursor: 'pointer' }}><Label color={t.text} size={12} weight={500}>{`Pooled · ${entry.pooled_from!.length} machines`}</Label></div> : showMachine && entry.machine_name ? <Label color={t.textSecondary} size={11}>{`On ${entry.machine_name}`}</Label> : null}
  {signIn && <div testId={signIn.testId} onClick={signIn.onClick} style={{ alignSelf: 'flex-start', cursor: 'pointer' }}><Label color={t.text} size={12} weight={500}>{signIn.label}</Label></div>}</div>
}

type PlanAgent = { key: string; cost: number }
const multipleLabel = (multiple: number) => `${multiple >= 10 ? Math.round(multiple).toLocaleString() : multiple.toFixed(1)}×`
function PlanValue({ agents, plans, period }: { agents: PlanAgent[]; plans: Record<string, string>; period: Period }) {
  const t = useTheme()
  const [error, setError] = useState<string | null>(null)
  const [manual, setManual] = useState<PlanPrices>(() => cleanPrices(load('usage.plan-costs', null)))
  const [legacy, setLegacy] = useState<number | null>(() => { const n = Number(load('usage.plan-cost', null)); return Number.isFinite(n) && n > 0 ? n : null })
  const [movedTo, setMovedTo] = useState<string | null>(null)
  const [editKey, setEditKey] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const persist = (prices: PlanPrices, nextLegacy: number | null) => {
    try { savePreference('usage.plan-costs', prices); savePreference('usage.plan-cost', nextLegacy); setManual(prices); setLegacy(nextLegacy); setError(null); return true }
    catch { setError('Unable to save plan cost. Check your local preferences folder and try again.'); return false }
  }
  // Migrate the old single cost once the agents with turns are known. It is
  // cleared from its old key either way, so it can never be counted twice.
  const migrated = useRef(false)
  useEffect(() => {
    if (migrated.current || legacy === null || !agents.length) return
    migrated.current = true
    if (Object.keys(manual).length) { persist(manual, null); return }
    const { prices, unassigned } = migrateLegacy(legacy, agents.map(a => a.key).filter(key => key !== 'all'))
    if (!unassigned && persist(prices, null)) setMovedTo(Object.keys(prices)[0] ?? null)
  }, [agents, legacy, manual])
  const rows = agents.map(agent => {
    const plan = plans[agent.key]
    const price = effectivePrice(manual[agent.key], knownPlanPrice(agent.key, plan))
    return { ...agent, plan, price, multiple: price ? valueMultiple(agent.cost, price.price, period) : null }
  })
  const combined = combinedMultiple(rows.map(r => ({ cost: r.cost, monthly: r.price?.price ?? null })), period)
  const priced = rows.filter(r => r.price)
  const periodSpent = priced.reduce((sum, r) => sum + (periodCost(r.price!.price, period) ?? 0), 0)
  const periodLabel = period === '24h' ? 'in the last 24 hours' : period === '7' ? 'in the last 7 days' : period === '30' ? 'in the last 30 days' : 'so far'
  const save = (key: string) => {
    const n = Number(draft)
    const next = { ...manual }
    if (Number.isFinite(n) && n > 0) next[key] = n; else delete next[key]
    if (persist(next, legacy)) setEditKey(null)
  }
  const assignLegacy = (key: string) => { if (legacy !== null && persist({ ...manual, [key]: legacy }, null)) setMovedTo(key) }
  return <div style={{ ...column, gap: 10, padding: 18, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}>
    <Label color={t.text} size={13} weight={600}>Subscription value</Label>
    {error && <Label color={t.red} size={12}>{error}</Label>}
    {movedTo && <Label color={t.textSecondary} size={12}>{`Your old plan cost moved to ${providerName(movedTo)}. Change it below if that is wrong.`}</Label>}
    {legacy !== null && <div style={{ ...column, gap: 8 }}>
      <Label color={t.textSecondary} size={12} lineHeight={19}>{`Your old plan cost of $${legacy}/mo is not assigned to an agent yet. Pick the agent it belonged to.`}</Label>
      <div style={{ ...row, flexWrap: 'wrap' }}>{agents.map(agent => <Button key={agent.key} testId={`usage-plan-assign-${agent.key}`} variant="secondary" onClick={() => assignLegacy(agent.key)}>{providerName(agent.key)}</Button>)}</div>
    </div>}
    {combined !== null && <Label color={t.text} size={42} weight={600}>{multipleLabel(combined)}</Label>}
    <Label color={t.textSecondary} size={12} lineHeight={19} style={{ maxWidth: 480 }}>{combined !== null
      ? `You ran ${usd(priced.reduce((sum, r) => sum + r.cost, 0))} of pay-as-you-go compute on ${usd(periodSpent)} of subscription ${periodLabel}${priced.length < rows.length ? ', counting only agents with a plan price' : ''}.`
      : priced.length ? 'Pick a 7- or 30-day period to see your value multiple.'
      : 'Add a plan cost per agent to see how much pay-as-you-go compute each flat fee actually covers.'}</Label>
    {rows.map(agent => <div key={agent.key} style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
      <div style={row}>
        {agent.key !== 'all' && <ProviderMark kind={agent.key} size={14} />}
        <Label color={t.text} size={13}>{agent.key === 'all' ? 'All agents' : providerName(agent.key)}</Label>
        {agent.plan && <Label color={t.textSecondary} size={12}>{agent.plan}</Label>}
        {agent.multiple !== null && <Label color={t.text} size={13} weight={600}>{multipleLabel(agent.multiple)}</Label>}
        <Label color={t.textSecondary} size={12}>{usd(agent.cost)}</Label>
      </div>
      {editKey === agent.key
        ? <div style={row}><TextField label={`Monthly plan cost for ${providerName(agent.key)}`} testId={`usage-plan-input-${agent.key}`} autoFocus value={draft} onChange={v => setDraft(v.replace(/[^0-9.]/g, ''))} onSubmit={() => save(agent.key)} onKeyDown={e => { if (e.key === 'escape') setEditKey(null) }} placeholder="200" width={96} /><Button variant="primary" onClick={() => save(agent.key)}>Save</Button></div>
        : <Button testId={`usage-plan-edit-${agent.key}`} variant={agent.price ? 'secondary' : 'primary'} onClick={() => { setDraft(manual[agent.key] ? String(manual[agent.key]) : ''); setEditKey(agent.key) }}>{agent.price ? `$${agent.price.price}/mo${agent.price.source === 'read' ? ' · read from account' : ''}` : 'Set plan cost'}</Button>}
    </div>)}
  </div>
}
