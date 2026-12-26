// Shared explicit Agent / Model / Effort selector card for Koko Pals.
// A Pal with no chosen model runs on the computer's default agent and model, so picking one is optional.
import { useEffect, useMemo, useState } from 'react'
import type { PalModel, ProviderInstance } from '../../../../packages/koko-client/src/types.ts'
import { findModel, modelQualifier, selectorEffort, triggerTraits } from '../../../../packages/koko-client/src/models.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { accountLead, ModelPicker, ModelTriggerLabel } from '../composer/ModelPicker.tsx'
import { ensureLoaded, loadProviders, useComposer } from '../composer/store.ts'
import { Icon } from '../icons.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { N } from '../nav/glyphs.ts'
import { raisedFill, raisedRim, useGlass } from '../platform/glass.ts'
import { agentLabel, modelAfterAgentPick } from '../schedules/templates.ts'
import { useApp } from '../state.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'

function hasExplicitPalModel(model: PalModel | undefined | null): boolean {
  return !!model?.provider?.kind && !!model?.model
}

export function palModelLabel(model: PalModel | undefined | null): string {
  if (!hasExplicitPalModel(model)) return 'Default model'
  const kind = model!.provider!.kind
  const modelText = model!.model || agentLabel(kind, PROVIDER_LABEL[kind], kind)
  return model!.effort ? `${modelText} · ${formatEffort(model!.effort)}` : modelText
}

export function PalModelControl({
  model,
  onChange,
  priority,
  side = 'bottom',
  testId = 'pal-model-control',
}: {
  model: PalModel
  onChange: (next: PalModel) => void
  priority?: number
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
  const available = useMemo(() => providers.filter((p) => p.available && p.kind !== 'acp'), [providers])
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
  const modelName = model.model ? agentLabel(model.model, current?.display_name, agentName) : 'Default model'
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

  const solidFill = t.v('--app-settings-card-surface')
  const solidHover = ink(t, dark ? 0.07 : 0.04)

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
          onChange({ ...model, provider: { ...provider, instance: instance ?? 'default' }, model: model.model ?? current?.id ?? models[0]?.id ?? null })
          return true
        }}
        onModelChange={async (next, effort) => {
          onChange({ provider, model: next || null, effort: effort ?? null })
          return true
        }}
        onEffortChange={async (effort) => {
          onChange({ provider, model: model.model ?? current?.id ?? models.find((m) => m.is_default)?.id ?? null, effort })
          return true
        }}
        onProviderChange={async (next: ProviderInstance, choice) => {
          const nextStatus = available.find((p) => p.kind === next.kind)
          const nextDefault = nextStatus?.models?.find((m) => m.is_default)?.id ?? nextStatus?.models?.[0]?.id ?? null
          const picked = modelAfterAgentPick(provider.kind, next.kind, model.model ?? null, choice?.model) ?? nextDefault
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
              borderColor: open ? t.link : raisedRim(g, hover ? ink(t, 0.16) : t.glass.settingsCardBorder),
              backgroundColor: g.on ? raisedFill(g, solidFill, hover || open) : hover || open ? solidHover : solidFill,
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
                backgroundColor: ink(t, dark ? 0.07 : 0.05),
              }}
            >
              {chosen
                ? <ProviderMark kind={provider.kind} size={17} />
                : <Icon source={N.agentSettings} size={16} color={t.textSecondary} style={{ pointerEvents: 'none' }} />}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={17} weight={600} truncate>
                {chosen ? modelName : 'Default model'}
              </Label>
              <Label color={t.textSecondary} size={11.5} lineHeight={15} truncate>
                {chosen
                  ? metaParts.join(' · ')
                  : "Follows this computer's default"}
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
                backgroundColor: ink(t, hover || open ? 0.09 : 0.05),
              }}
            >
              <Label color={t.textSecondary} size={11.5} lineHeight={15} weight={600}>
                Change
              </Label>
              <Chevron open={open} source={N.chevronDown} turn={180} duration={0.22} size={11} color={t.textSecondary} />
            </div>
          </div>
        )}
      />
    </div>
  )
}
