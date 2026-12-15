// The pooled view across accounts, per provider: the headline (the cycle
// pool with the most left), capacity-weighted levels per comparable window,
// the recovery waves, the unlock countdown, and the use-before-reset hint.
// A provider whose model readings differ from its all-models ones gets an
// All models / By model switch. The daemon computes the pools; the words come from the shared client
// so mobile reads the same. Per-account cards stay right below.
import { useState } from 'react'
import { exhaustedNote, FORECAST_VIEW_LABELS, forecastProviders, headlineLabel, headlineNextLabel, poolBasisLabel, poolLabel, poolLevelLabel, providerPools, unlockLabel, useBeforeResetLabel, waveLabel, type ForecastView } from '../../../../packages/koko-client/src/quotaForecast.ts'
import type { AccountSummary, QuotaForecast, UseBeforeReset } from '../../../../packages/koko-client/src/types.ts'
import { PROVIDER_NAMES } from '@/lib/providerUsage'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { column, row } from './controls.tsx'

/** An account's name for a hint: the saved name, else the email in its key, else its instance. */
export function hintAccountName(hint: Pick<UseBeforeReset, 'provider' | 'instance' | 'account_key'>, accounts: AccountSummary[]): string {
  const account = accounts.find(a => a.key && hint.account_key && a.key === hint.account_key) ?? accounts.find(a => a.provider.kind === hint.provider && a.provider.instance === hint.instance)
  const agent = PROVIDER_NAMES[hint.provider] ?? hint.provider
  const name = account?.name ?? hint.account_key?.split(':').slice(1).join(':') ?? hint.instance
  return name ? `${agent} · ${name}` : agent
}

export function ForecastSection({ forecast, accounts }: { forecast?: QuotaForecast; accounts: AccountSummary[] }) {
  const t = useTheme()
  const now = Date.now()
  const [views, setViews] = useState<Partial<Record<string, ForecastView>>>({})
  const providers = forecastProviders(forecast)
  const hint = useBeforeResetLabel(forecast?.use_before_reset, h => hintAccountName(h, accounts), now)
  if (!providers.length && !hint) return null
  return <div testId="usage-forecast" style={{ ...column, gap: 12 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>Across accounts</Label><Label color={t.textSecondary} size={12}>Forecasts assume nothing else is used</Label></div>
    {hint && <Label color={t.text} size={12} lineHeight={18}>{hint}</Label>}
    {providers.map(target => {
      const view = views[target.provider] ?? 'all_models'
      const name = PROVIDER_NAMES[target.provider] ?? target.provider
      const next = target.headline && headlineNextLabel(target.headline, now)
      const pools = providerPools(target, view)
      return <div key={target.provider} testId={`usage-forecast-${target.provider}`} style={{ ...column, gap: 10 }}>
        <div style={{ ...row, gap: 8 }}>
          <ProviderMark kind={target.provider} size={16} />
          <Label color={t.text} size={13} weight={600} style={{ flexGrow: 1 }} truncate>{name}</Label>
          {target.split && <Segmented size="sm" aria-label={`${name} limits`} value={view} options={(['all_models', 'by_model'] as const).map(value => ({ value, label: FORECAST_VIEW_LABELS[value] }))} onChange={value => setViews(current => ({ ...current, [target.provider]: value as ForecastView }))} testId={`usage-forecast-view-${target.provider}`} />}
        </div>
        {target.headline && <div testId={`usage-headline-${target.provider}`} style={{ ...column, gap: 4 }}>
          <Label color={t.text} size={13}>{headlineLabel(target.headline)}</Label>
          {next && <Label color={t.textSecondary} size={12}>{next}</Label>}
        </div>}
        {pools.length > 0 && <div style={{ ...row, width: '100%', alignItems: 'stretch', flexWrap: 'wrap', gap: 14 }}>
          {pools.map(pool => {
            const note = exhaustedNote(pool)
            return <div key={`${pool.provider}:${pool.window_minutes}:${pool.window}`} testId={`usage-pool-${pool.provider}-${pool.window_minutes}`} style={{ ...column, flexBasis: 248, flexGrow: 1, gap: 8, padding: 16, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}>
              <Label color={t.text} size={13} weight={500} truncate>{poolLabel(pool)}</Label>
              <Label color={t.text} size={13}>{poolLevelLabel(pool)}</Label>
              <div role="meter" aria-label={`${name} ${poolLabel(pool)} across accounts`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pool.remaining_percent)} aria-valuetext={poolLevelLabel(pool)} style={{ height: 4, backgroundColor: ink(t, .1), borderRadius: 2 }}><div style={{ width: `${Math.min(100, Math.max(0, pool.remaining_percent))}%`, height: 4, backgroundColor: ink(t, pool.estimated ? .4 : .65), borderRadius: 2 }} /></div>
              <Label color={t.textSecondary} size={11}>{poolBasisLabel(pool)}</Label>
              {pool.unlock && <Label color={t.warning} size={12}>{unlockLabel(pool.unlock, pool, now)}</Label>}
              {(pool.waves ?? []).slice(0, 4).map(wave => <Label key={wave.at} color={t.textSecondary} size={12}>{waveLabel(wave, pool, now)}</Label>)}
              {note && <Label color={t.textSecondary} size={11} lineHeight={16}>{note}</Label>}
            </div>
          })}
        </div>}
      </div>
    })}
  </div>
}
