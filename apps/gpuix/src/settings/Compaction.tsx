// Settings → Agent providers → Behavior. Each available agent gets one row for its supported compaction controls.
import { useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import {
  AUTO_COMPACT_CHOICES,
  BACKGROUND_COMPACTION_COPY,
  BACKGROUND_COMPACTION_HARNESSES,
  DEFAULT_BACKGROUND_START_PERCENT,
  AUTO_COMPACT_HARNESSES,
  IDLE_COMPACTION_HARNESSES,
  IDLE_COMPACTION_OPTIONS,
  autoCompactLabel,
  idleCompactionLabel,
} from '../../../../packages/koko-client/src/compaction.ts'
import type { CompactionSettings, IdleCompaction, ProviderKind, Settings } from '../../../../packages/koko-client/src/types.ts'
import { Switch } from '../kit/Switch.tsx'
import { MenuItem, MenuSeparator, MenuSub } from '../nav/overlay.tsx'
import { useNav } from '../nav/store.ts'
import { Row, Section, Select } from './controls.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'

const DEFAULT_COMPACTION: CompactionSettings = { idle: 'when_you_return' }

/** "Start at" choices for a background copy, in percent of the compaction limit. */
const BACKGROUND_START_CHOICES = [50, 60, 70, 75, 80, 85, 90, 95] as const

function compaction(settings: Settings | null | undefined): CompactionSettings {
  return settings?.compaction ?? DEFAULT_COMPACTION
}

/** How many accounts choose their own "Compact idle threads". */
export function accountOverrides(settings: Settings | null | undefined): number {
  return Object.values(settings?.providers ?? {}).reduce((count, provider) => count + Object.keys(provider?.idle_compaction ?? {}).length, 0)
}

export function overridesStatus(count: number): string | undefined {
  if (count === 0) return undefined
  return count === 1 ? '1 account uses its own setting.' : `${count} accounts use their own setting.`
}

/** One account's own choice, or `null` to follow the global one. */
export function setAccountIdleCompaction(kind: ProviderKind, instance: string, mode: IdleCompaction | null) {
  const settings = latestSettings()
  if (!settings) return
  const provider = settings.providers[kind] ?? { env: {} }
  const idle_compaction = { ...provider.idle_compaction }
  if (mode) idle_compaction[instance] = mode
  else delete idle_compaction[instance]
  void updateSettings({ providers: { ...settings.providers, [kind]: { ...provider, idle_compaction } } })
}

const limitColumn = { display: 'flex', justifyContent: 'center', width: 140, flexShrink: 0 } as const
const backgroundColumn = { ...limitColumn, width: 116 }

export function CompactionSection() {
  const t = useTheme()
  const [details, setDetails] = useState(false)
  const { settings: s } = useSettings()
  const providers = useNav((state) => state.providers)
  if (!s) return null
  const current = compaction(s)
  const option = IDLE_COMPACTION_OPTIONS.find((item) => item.value === current.idle) ?? IDLE_COMPACTION_OPTIONS[0]!
  const change = (patch: Partial<CompactionSettings>) => void updateSettings({ compaction: { ...compaction(latestSettings()), ...patch } })
  const setThreshold = (kind: ProviderKind, tokens: number | null) => {
    const thresholds = { ...compaction(latestSettings()).auto_compact_tokens }
    if (tokens) thresholds[kind] = tokens
    else delete thresholds[kind]
    change({ auto_compact_tokens: thresholds })
  }
  const setBackground = (kind: ProviderKind, on: boolean) => {
    const others = (compaction(latestSettings()).background ?? []).filter((item) => item !== kind)
    change({ background: on ? [...others, kind] : others })
  }
  const agents = selectableProviders(providers).filter(({ available, kind }) => available && (AUTO_COMPACT_HARNESSES.includes(kind) || BACKGROUND_COMPACTION_HARNESSES.includes(kind)))
  const backgroundOn = (current.background ?? []).length > 0
  const startPercent = current.background_start_percent ?? DEFAULT_BACKGROUND_START_PERCENT
  return (
    <Section id="compaction" title="Compaction">
      <Row title="Compact idle threads" description={option.description} status={overridesStatus(accountOverrides(s))} shared="compaction">
        <Select label="Compact idle threads" testId="settings-idle-compaction" value={current.idle} options={IDLE_COMPACTION_OPTIONS.map(({ value, label }) => ({ value, label }))} onChange={(value) => change({ idle: value as IdleCompaction })} />
      </Row>
      {agents.length > 0 && <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 18, paddingRight: 18, paddingTop: 10, paddingBottom: 10 }}>
        <Label color={t.textSecondary} size={12} weight={500} style={{ flexGrow: 1 }}>Agent</Label>
        <div style={limitColumn}><Label color={t.textSecondary} size={12} weight={500}>Auto-compact at</Label></div>
        <div style={backgroundColumn}><Label color={t.textSecondary} size={12} weight={500}>Background (Labs)</Label></div>
      </div>}
      {agents.map(({ kind, display_name }) => {
        const tokens = current.auto_compact_tokens?.[kind]
        return <div key={kind} style={{ display: 'flex', alignItems: 'center', paddingLeft: 18, paddingRight: 18, height: 46 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexGrow: 1, minWidth: 0, gap: 8 }}>
            <ProviderMark kind={kind} size={16} />
            <Label color={t.text} size={14} weight={500} truncate>{display_name}</Label>
          </div>
          <div style={limitColumn}>
            {AUTO_COMPACT_HARNESSES.includes(kind) ? <Select
              label={`${display_name} auto-compact threshold`}
              testId={`settings-auto-compact-${kind}`}
              compact
              value={tokens ? String(tokens) : ''}
              options={AUTO_COMPACT_CHOICES.map((choice) => ({ value: choice ? String(choice) : '', label: autoCompactLabel(choice) }))}
              onChange={(value) => setThreshold(kind, value ? Number(value) : null)}
            /> : <Label color={t.textTertiary} size={13}>Agent default</Label>}
          </div>
          <div style={backgroundColumn}>
            {BACKGROUND_COMPACTION_HARNESSES.includes(kind) && <Switch
              aria-label={`${BACKGROUND_COMPACTION_COPY.label} for ${display_name}`}
              testId={`settings-background-compaction-${kind}`}
              checked={(current.background ?? []).includes(kind)}
              onCheckedChange={(on) => setBackground(kind, on)}
            />}
          </div>
        </div>
      })}
      {/* Keep the footer in one list item so toggling the last agent doesn't change the scroll anchor. */}
      {agents.length > 0 && <div style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
              <Label color={t.textSecondary} size={13} lineHeight={19} style={{ width: '100%' }}>Background compaction uses extra tokens to summarize while you work. Changes apply when the agent next starts.</Label>
            </div>
            <Button testId="settings-compaction-details" size="sm" variant="ghost" onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'How it works'}</Button>
          </div>
          {details && <Label color={t.textSecondary} size={13} lineHeight={19} style={{ width: '100%' }}>Default uses the agent’s own token limit. Koko discards a prepared copy if the thread changes. Codex and OpenCode 2.3.1 or later write their own summaries. Custom Codex providers and proxies need remote compaction v2.</Label>}
        </div>
        {backgroundOn && (
          <Row title="Start preparing at" description="Start the background summary at this percentage of the auto-compact limit.">
            <Select
              label="Start background compaction at"
              testId="settings-background-compaction-start"
              compact
              value={String(startPercent)}
              options={BACKGROUND_START_CHOICES.map((percent) => ({ value: String(percent), label: `${percent}%` }))}
              onChange={(value) => change({ background_start_percent: Number(value) })}
            />
          </Row>
        )}
      </div>}
    </Section>
  )
}

/** The account ⋯ menu's "Compact idle threads": follow the global choice, or the account's own. */
export function AccountIdleCompaction({ kind, instance, testId }: { kind: ProviderKind; instance: string; testId: string }) {
  const { settings } = useSettings()
  if (!IDLE_COMPACTION_HARNESSES.includes(kind)) return null
  const own = settings?.providers[kind]?.idle_compaction?.[instance] ?? null
  const global = compaction(settings).idle
  return (
    <MenuSub id="idle-compaction" testId={testId} label="Compact idle threads" width={280}>
      <MenuItem id="idle-compaction-default" testId={`${testId}-default`} label={`Use default (${idleCompactionLabel(global)})`} checked={own === null} onSelect={() => setAccountIdleCompaction(kind, instance, null)} />
      <MenuSeparator />
      {IDLE_COMPACTION_OPTIONS.map(({ value, label }) => (
        <MenuItem key={value} id={`idle-compaction-${value}`} testId={`${testId}-${value}`} label={label} checked={own === value} onSelect={() => setAccountIdleCompaction(kind, instance, value)} />
      ))}
    </MenuSub>
  )
}

/** The same choice as a pop-up, for an account's detail pane in Settings › Accounts (null for agents without it). */
export function AccountIdleCompactionSelect({ kind, instance, testId }: { kind: ProviderKind; instance: string; testId: string }) {
  const { settings } = useSettings()
  if (!IDLE_COMPACTION_HARNESSES.includes(kind)) return null
  const own = settings?.providers[kind]?.idle_compaction?.[instance] ?? null
  const global = compaction(settings).idle
  // The pane is narrow: the default's own choice is named in the menu, not on the button.
  const options = [{ value: 'default', label: own ? `Use default (${idleCompactionLabel(global)})` : 'Use default' }, ...IDLE_COMPACTION_OPTIONS.map(({ value, label }) => ({ value, label }))]
  return <Select compact testId={testId} label="Compact idle threads" value={own ?? 'default'} options={options} onChange={(value) => setAccountIdleCompaction(kind, instance, value === 'default' ? null : value as IdleCompaction)} />
}
