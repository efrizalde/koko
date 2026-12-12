// Settings → Agent providers → Compaction (issue #295): "Compact idle threads" with a count of the accounts that
// choose for themselves (their detail pane in Settings › Accounts, `AccountIdleCompactionSelect`), and "Auto-compact at", one compact select per agent
// that has its own limit, like "Default models". Labs: "Compact in the background" (issue #386), one switch per agent that can
// prepare a compacted copy safely, and when it starts. Words are shared (`packages/koko-client/src/compaction.ts`).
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

export function CompactionSection() {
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
  const agents = providers.filter((provider) => provider.available && AUTO_COMPACT_HARNESSES.includes(provider.kind))
  const backgroundAgents = providers.filter((provider) => provider.available && BACKGROUND_COMPACTION_HARNESSES.includes(provider.kind))
  const backgroundOn = (current.background ?? []).length > 0
  const startPercent = current.background_start_percent ?? DEFAULT_BACKGROUND_START_PERCENT
  return (
    <Section id="compaction" title="Compaction">
      <Row title="Compact idle threads" description={option.description} status={overridesStatus(accountOverrides(s))} shared="compaction">
        <Select label="Compact idle threads" testId="settings-idle-compaction" value={current.idle} options={IDLE_COMPACTION_OPTIONS.map(({ value, label }) => ({ value, label }))} onChange={(value) => change({ idle: value as IdleCompaction })} />
      </Row>
      {agents.length > 0 && <Row title="Auto-compact at" description="Agents summarize a thread when its context passes this size. Default keeps each agent’s own limit." />}
      {agents.map((provider) => {
        const tokens = current.auto_compact_tokens?.[provider.kind] ?? null
        return (
          <Row key={provider.kind} title={provider.display_name} mark={provider.kind}>
            <Select
              label={`${provider.display_name} auto-compact threshold`}
              testId={`settings-auto-compact-${provider.kind}`}
              compact
              value={tokens ? String(tokens) : ''}
             
              options={AUTO_COMPACT_CHOICES.map((choice) => ({ value: choice ? String(choice) : '', label: autoCompactLabel(choice) }))}
              onChange={(value) => setThreshold(provider.kind, value ? Number(value) : null)}
            />
          </Row>
        )
      })}
      {backgroundAgents.length > 0 && <Row title={`${BACKGROUND_COMPACTION_COPY.label} (Labs)`} description={BACKGROUND_COMPACTION_COPY.description} />}
      {backgroundAgents.map((provider) => (
        <Row key={`background-${provider.kind}`} title={provider.display_name} mark={provider.kind}>
          <Switch
            aria-label={`${BACKGROUND_COMPACTION_COPY.label} for ${provider.display_name}`}
            testId={`settings-background-compaction-${provider.kind}`}
            checked={(current.background ?? []).includes(provider.kind)}
            onCheckedChange={(on) => setBackground(provider.kind, on)}
          />
        </Row>
      ))}
      {backgroundAgents.length > 0 && backgroundOn && (
        <Row title="Start preparing at" description="How full the context is, against the auto-compact limit, when Koko starts the copy.">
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
