import { describe, expect, test } from 'bun:test'
import type { ProviderModel, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { modelNameIn, threadCatalogKey, threadModels } from './modelName.ts'

const claude = { kind: 'claude-code', instance: 'default' } as const
const status = (...models: [id: string, resolved: string, name: string][]) => ({
  kind: 'claude-code',
  models: models.map(([id, resolved_id, display_name]) => ({ id, resolved_id, display_name, efforts: [], variants: [], parameters: [] }) as unknown as ProviderModel),
}) as unknown as ProviderStatus

// What each list said after Claude Code updated: the app-wide one was read before the update, the thread's after it.
const before = status(['opus', 'claude-opus-5-5', 'Claude Opus 5.5'])
const after = status(['opus', 'claude-opus-5-6', 'Claude Opus 5.6'], ['claude-opus-5-5', 'claude-opus-5-5', 'Claude Opus 5.5'])

test('a Grok Build id reads as a name before its catalog loads', () => {
  expect(modelNameIn([], 'grok-4.7[context=500000,fast=true]')).toBe('Grok 4.7')
  expect(modelNameIn([], 'composer-2.5')).toBe('Composer 2.5')
  expect(modelNameIn([], 'grok-4.7-high-fast')).toBe('grok-4.7-high-fast')
})

test('a Muse Code id reads as a name before its catalog loads', () => {
  expect(modelNameIn([], 'muse-spark-1.3')).toBe('Muse Spark 1.3')
  expect(modelNameIn([], 'muse-spark-1.3[x=1]')).toBe('muse-spark-1.3[x=1]')
})

describe('threadModels', () => {
  const data = { providers: [before], remote: {}, catalog: { key: threadCatalogKey('t1', claude), status: after } }

  test("an alias reads as the thread's own catalog names it, as in the model picker", () => {
    expect(modelNameIn(threadModels(data, 't1', claude), 'opus')).toBe('Claude Opus 5.6')
    expect(modelNameIn(threadModels(data, 't1', claude), 'claude-opus-5-5')).toBe('Claude Opus 5.5')
  })

  test("another thread's or account's catalog is not borrowed", () => {
    expect(threadModels(data, 't2', claude)).toBe(before.models!)
    expect(threadModels(data, 't1', { ...claude, instance: 'work' })).toBe(before.models!)
    expect(threadModels({ ...data, catalog: null }, 't1', claude)).toBe(before.models!)
  })

  test("a thread on another machine uses that machine's list", () => {
    const remote = { m2: { providers: [after], accounts: [], acpAgents: [], settings: null, loading: false, loaded: true } }
    expect(threadModels({ ...data, catalog: null, remote }, 't1', claude, 'm2')).toBe(after.models!)
    expect(threadModels({ ...data, catalog: null }, 't1', claude, 'm3')).toEqual([])
  })
})

test('an unlisted Claude id is made readable; a typed custom id stays as typed', () => {
  expect(modelNameIn([], 'claude-opus-5-6')).toBe('Claude Opus 5.6')
  expect(modelNameIn([], 'opus-5-6')).toBe('opus-5-6')
})

test('a blank catalog name falls back to the readable id', () => {
  const blank = status(['claude-opus-5-6', 'claude-opus-5-6', '   '])
  expect(modelNameIn(blank.models!, 'claude-opus-5-6')).toBe('Claude Opus 5.6')
})
