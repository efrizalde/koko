// The pooled view across accounts: capacity-weighted levels per comparable
// window, the recovery waves, the unlock countdown, and the use-before-reset
// hint. The daemon computes the pools; the words come from the shared client
// so mobile reads the same. Per-account cards stay right below.
import { exhaustedNote, forecastPools, poolBasisLabel, poolLevelLabel, unlockLabel, useBeforeResetLabel, waveLabel } from '../../../../packages/koko-client/src/quotaForecast.ts'
import type { AccountSummary, QuotaForecast, UseBeforeReset } from '../../../../packages/koko-client/src/types.ts'
import { PROVIDER_NAMES } from '@/lib/providerUsage'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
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
  const pools = forecastPools(forecast)
  const hint = useBeforeResetLabel(forecast?.use_before_reset, h => hintAccountName(h, accounts), now)
  if (!pools.length && !hint) return null
  return <div testId="usage-forecast" style={{ ...column, gap: 12 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}><Label color={t.text} size={14} weight={600}>Across accounts</Label><Label color={t.textSecondary} size={12}>Forecasts assume nothing else is used</Label></div>
    {hint && <Label color={t.text} size={12} lineHeight={18}>{hint}</Label>}
    <div style={{ ...row, width: '100%', alignItems: 'stretch', flexWrap: 'wrap', gap: 14 }}>
      {pools.map(pool => {
        const note = exhaustedNote(pool)
        return <div key={`${pool.provider}:${pool.window_minutes}:${pool.window}`} testId={`usage-pool-${pool.provider}-${pool.window_minutes}`} style={{ ...column, flexBasis: 248, flexGrow: 1, gap: 8, padding: 16, borderWidth: 1, borderColor: t.border, borderRadius: 12 }}>
          <div style={row}><ProviderMark kind={pool.provider} size={16} /><Label color={t.text} size={13} weight={500} style={{ flexGrow: 1 }} truncate>{`${PROVIDER_NAMES[pool.provider] ?? pool.provider} · ${pool.window}`}</Label></div>
          <Label color={t.text} size={13}>{poolLevelLabel(pool)}</Label>
          <div role="meter" aria-label={`${pool.window} across accounts`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pool.remaining_percent)} aria-valuetext={poolLevelLabel(pool)} style={{ height: 4, backgroundColor: ink(t, .1), borderRadius: 2 }}><div style={{ width: `${Math.min(100, Math.max(0, pool.remaining_percent))}%`, height: 4, backgroundColor: ink(t, pool.estimated ? .4 : .65), borderRadius: 2 }} /></div>
          <Label color={t.textSecondary} size={11}>{poolBasisLabel(pool)}</Label>
          {pool.unlock && <Label color={t.warning} size={12}>{unlockLabel(pool.unlock, pool, now)}</Label>}
          {(pool.waves ?? []).slice(0, 4).map(wave => <Label key={wave.at} color={t.textSecondary} size={12}>{waveLabel(wave, pool, now)}</Label>)}
          {note && <Label color={t.textSecondary} size={11} lineHeight={16}>{note}</Label>}
        </div>
      })}
    </div>
  </div>
}
