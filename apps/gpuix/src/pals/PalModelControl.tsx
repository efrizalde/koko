// Shared explicit Agent / Model / Effort picker for Koko Pals.
// Pals never silently fall back to the app's default agent — the user always picks a model explicitly.
import { useEffect, useMemo } from 'react'
import type { PalModel, ProviderInstance } from '../../../../packages/koko-client/src/types.ts'
import { findModel, modelQualifier, selectorEffort, triggerTraits } from '../../../../packages/koko-client/src/models.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { accountLead, ModelPicker, ModelTriggerLabel } from '../composer/ModelPicker.tsx'
import { ensureLoaded, loadProviders, useComposer } from '../composer/store.ts'
import { agentLabel, modelAfterAgentPick } from '../schedules/templates.ts'
import { useApp } from '../state.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'

export function hasExplicitPalModel(model: PalModel | undefined | null): boolean {
  return !!model?.provider?.kind && !!model?.model
}

export function palModelLabel(model: PalModel | undefined | null): string {
  if (!hasExplicitPalModel(model)) return 'Select model'
  const kind = model!.provider!.kind
  const modelText = model!.model || agentLabel(kind, PROVIDER_LABEL[kind], kind)
  return model!.effort ? `${modelText} · ${formatEffort(model!.effort)}` : modelText
}

export function PalModelControl({
  model,
  onChange,
  priority,
  label = 'Model',
  side = 'bottom',
  testId = 'pal-model-control',
}: {
  model: PalModel
  onChange: (next: PalModel) => void
  priority?: number
  label?: string
  side?: 'top' | 'bottom'
  testId?: string
}) {
  const t = useTheme()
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
  const modelName = model.model ? agentLabel(model.model, current?.display_name, agentName) : 'Select a model…'
  const chosen = hasExplicitPalModel(model)

  return (
    <div
      testId={testId}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        paddingLeft: 12,
        paddingRight: 10,
        height: 40,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: chosen ? ink(t, 0.1) : (t.variant === 'dark' ? '#5a4a30' : '#d9a441'),
        backgroundColor: chosen ? ink(t, 0.03) : (t.variant === 'dark' ? '#383024' : '#fff8eb'),
      }}
    >
      <ProviderMark kind={provider.kind} size={15} />
      <Label color={t.text} size={13} weight={500} style={{ flexGrow: 1 }}>{label}</Label>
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
            qualifier={current ? modelQualifier(models, current) : null}
            fast={traits.fast}
            effort={chosen && effortLabel ? formatEffort(effortLabel) : null}
            traits={traits.labels}
          />
        )}
      />
    </div>
  )
}
