import { expect, test } from 'bun:test'
import type { ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { palModelLabel } from './PalModelControl.tsx'

const provider = { kind: 'codex', instance: 'default' } as const

test('Pal labels use the provider catalog, including resolved aliases', () => {
  const catalog = {
    kind: 'codex', models: [{ id: 'latest', resolved_id: 'gpt-6-luna', display_name: 'GPT Luna' }],
  } as ProviderStatus
  expect(palModelLabel({ provider, model: 'gpt-6-luna', effort: 'high' }, [catalog])).toBe('GPT Luna · High')
})

test('Pal labels stay readable while the catalog loads', () => {
  expect(palModelLabel({ provider, model: 'gpt-6-luna' }, [])).toBe('GPT 6 Luna')
  expect(palModelLabel({ provider, model: 'opus' }, [])).toBe('Opus')
  expect(palModelLabel({ provider, model: 'custom/abc-1' }, [])).toBe('custom/abc-1')
  expect(palModelLabel({}, [])).toBe('No model')
})

test('Antigravity shows the selected effort once before and after the catalog loads', () => {
  const provider = { kind: 'antigravity', instance: 'default' } as const
  const model = { provider, model: 'gemini-helium-high', effort: 'medium' }
  const catalog = {
    kind: provider.kind, models: [{ id: model.model, display_name: 'Gemini Helium' }],
  } as ProviderStatus
  expect(palModelLabel(model, [])).toBe('Gemini Helium · Medium')
  expect(palModelLabel(model, [catalog])).toBe('Gemini Helium · Medium')
  expect(palModelLabel({ ...model, effort: null }, [])).toBe('Gemini Helium High')
})
