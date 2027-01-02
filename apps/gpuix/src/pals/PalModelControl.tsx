// Shared explicit Agent / Model / Effort selector card for Koko Pals.
// Pals never silently fall back to the app's default agent — the user always chooses an explicit agent and model.
import { useEffect, useMemo, useState } from 'react'
import type { PalModel, ProviderInstance } from '../../../../packages/koko-client/src/types.ts'
import { findModel, modelQualifier, selectorEffort, triggerTraits } from '../../../../packages/koko-client/src/models.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { accountLead, ModelPicker, ModelTriggerLabel } from '../composer/ModelPicker.tsx'
import { ensureLoaded, getData, loadProviders, useComposer } from '../composer/store.ts'
import { Icon } from '../icons.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { withAlpha } from '../kit/Switch.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { N } from '../nav/glyphs.ts'
import { raisedFill, raisedRim, useGlass } from '../platform/glass.ts'
import { agentLabel, modelAfterAgentPick } from '../schedules/templates.ts'
import { useApp } from '../state.ts'
import { ink, Label, modelLabel, ProviderMark, useTheme } from '../ui.tsx'

export function hasExplicitPalModel(model: PalModel | undefined | null): boolean {
  return !!model?.provider?.kind && !!model?.model
}

function palModelName(id: string, display: string | undefined, kind: ProviderInstance['kind'], effort?: string | null): string {
  if (display && display !== id) return display
  // Antigravity stores one representative tier per family. The selected effort overrides it.
  if (kind === 'antigravity' && effort && id.startsWith('gemini-')) {
    id = id.replace(/-(low|medium|high|xhigh|max)$/, '')
  }
  return /^(gpt-|gemini-|opus$|sonnet$|haiku$)/.test(id) ? modelLabel(id).replaceAll('-', ' ') : id
}

export function palModelLabel(model: PalModel | undefined | null, providers = getData().providers): string {
  if (!model?.provider?.kind || !model.model) return 'No model'
  const models = providers.find((p) => p.kind === model.provider?.kind)?.models ?? []
  const name = palModelName(model.model, findModel(models, model.model)?.display_name, model.provider.kind, model.effort)
  return model.effort ? `${name} · ${formatEffort(model.effort)}` : name
}

export function usePalModelLabel(model: PalModel | undefined | null): string {
  return useComposer((s) => palModelLabel(model, s.providers))
}

export function PalModelControl({
  model,
  onChange,
  priority,
  label,
  hint,
  side = 'bottom',
  testId = 'pal-model-control',
}: {
  model: PalModel
  onChange: (next: PalModel) => void
  priority?: number
  label?: string
  hint?: string
  side?: 'top' | 'bottom'
  testId?: string
}) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const [hover, setHover] = useState(false)
  const connection = useApp((s) => s.status)
  const providers = useComposer((s) => s.providers)
  const settings = useComposer((s) => s.settings)
  const accounts = useComposer((s) => s.accounts)
  const loading = useComposer((s) => s.providersLoading)
  const available = useMemo(() => selectableProviders(providers, model.provider?.kind).filter((p) => p.available && p.kind !== 'acp'), [providers, model.provider?.kind])
  useEffect(() => { if (connection === 'open') ensureLoaded() }, [connection])

  const fallback = available.find((p) => p.kind === settings?.default_provider) ?? available[0]
  const provider: ProviderInstance = model.provider ?? { kind: fallback?.kind ?? 'claude-code', instance: 'default' }
  const status = available.find((p) => p.kind === provider.kind)
  const models = status?.models ?? []
  const current = model.model ? findModel(models, model.model) : undefined
  const traits = triggerTraits(current, model.model ?? undefined)
  const effortLabel = model.effort ?? selectorEffort(current, model.model ?? undefined) ?? current?.default_effort ?? null
  const account = provider.instance !== 'default'
    ? accounts.find((a) => a.provider.kind === provider.kind && a.provider.instance === provider.instance) ?? null
    : null
  const agentName = agentLabel(provider.kind, PROVIDER_LABEL[provider.kind], provider.kind)
  const modelName = model.model ? palModelName(model.model, current?.display_name, provider.kind, effortLabel) : 'Choose a model'
  const chosen = hasExplicitPalModel(model)

  const qualifier = current ? modelQualifier(models, current) : null
  const metaParts = chosen
    ? [
        agentName,
        account?.name ?? null,
        qualifier,
        effortLabel ? formatEffort(effortLabel) : null,
        traits.fast ? 'Fast' : null,
        ...traits.labels,
      ].filter((part): part is string => !!part)
    : []

  const solidFill = chosen
    ? t.v('--app-settings-card-surface')
    : withAlpha(t.link, dark ? 0.08 : 0.045)
  const solidHover = chosen
    ? ink(t, dark ? 0.07 : 0.04)
    : withAlpha(t.link, dark ? 0.13 : 0.08)

  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
      <ModelPicker
        provider={provider}
        providers={available}
        model={model.model}
        effort={model.effort}
        canPickModel
        canPickProvider
        canReload={!!status?.available && status.supports_model_switch}
        loading={loading}
        busy={false}
        accounts={accounts}
        accountInstance={provider.instance}
        onAccountChange={async (instance) => {
          onChange({ ...model, provider: { ...provider, instance: instance ?? 'default' } })
          return true
        }}
        onModelChange={async (next, effort) => {
          onChange({ provider, model: next || null, effort: effort ?? null })
          return true
        }}
        onEffortChange={async (effort) => {
          onChange({ ...model, provider, effort })
          return true
        }}
        onProviderChange={async (next: ProviderInstance, choice) => {
          // Picking an agent alone never picks a model for the person.
          const picked = modelAfterAgentPick(provider.kind, next.kind, model.model ?? null, choice?.model)
          onChange({ provider: next, model: picked, effort: picked ? (choice?.effort ?? model.effort ?? null) : null })
          return true
        }}
        onReload={() => void loadProviders(true)}
        side={side}
        priority={priority}
        lead={accountLead(provider.kind, account)}
        label={() => (
          <ModelTriggerLabel
            account={account}
            model={modelName}
            qualifier={qualifier}
            fast={traits.fast}
            effort={chosen && effortLabel ? formatEffort(effortLabel) : null}
            traits={traits.labels}
          />
        )}
        trigger={(open) => (
          <div
            onMouseEnter={() => setHover(true)}
            onMouseLeave={() => setHover(false)}
            style={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              width: '100%',
              paddingLeft: 12,
              paddingRight: 14,
              paddingTop: 10,
              paddingBottom: 10,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: open
                ? t.link
                : chosen
                  ? raisedRim(g, hover ? ink(t, 0.16) : t.glass.settingsCardBorder)
                  : withAlpha(t.link, hover ? 0.55 : dark ? 0.36 : 0.32),
              backgroundColor: g.on
                ? (chosen ? raisedFill(g, solidFill, hover || open) : withAlpha(t.link, hover || open ? 0.16 : 0.1))
                : (hover || open ? solidHover : solidFill),
              cursor: 'pointer',
              overflow: 'hidden',
            }}
          >
            {g.on && <GlassEdge radius={12} color={g.highlight} />}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 32,
                height: 32,
                borderRadius: 9,
                flexShrink: 0,
                backgroundColor: chosen ? ink(t, dark ? 0.07 : 0.05) : withAlpha(t.link, dark ? 0.16 : 0.12),
              }}
            >
              {chosen
                ? <ProviderMark kind={provider.kind} size={17} />
                : <Icon source={N.agentSettings} size={16} color={t.link} style={{ pointerEvents: 'none' }} />}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={17} weight={600} truncate>
                {chosen ? modelName : (label ?? 'Choose a model')}
              </Label>
              <Label color={t.textSecondary} size={11.5} lineHeight={15} truncate>
                {chosen
                  ? metaParts.join(' · ')
                  : (hint ?? (loading ? 'Loading available agents…' : 'Pick an agent & model'))}
              </Label>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                flexShrink: 0,
                paddingLeft: 9,
                paddingRight: 8,
                height: 26,
                borderRadius: 999,
                backgroundColor: chosen ? ink(t, hover || open ? 0.09 : 0.05) : withAlpha(t.link, dark ? 0.2 : 0.12),
              }}
            >
              <Label color={chosen ? t.textSecondary : t.link} size={11.5} lineHeight={15} weight={600}>
                {chosen ? 'Change' : 'Select'}
              </Label>
              <Chevron open={open} source={N.chevronDown} turn={180} duration={0.22} size={11} color={chosen ? t.textSecondary : t.link} />
            </div>
          </div>
        )}
      />
    </div>
  )
}
