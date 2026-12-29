// The palette's status tabs: order, keyboard step, and which threads each
// tab may list, including archived threads fetched from other machines.
import { expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import {
  DEFAULT_PALETTE_TAB,
  PALETTE_STATUS_TABS,
  activePaletteThreads,
  byPaletteActivity,
  mergeArchivedPaletteThreads,
  nextPaletteStatusTab,
  paletteStatusCounts,
  paletteMessageHits,
  paletteTabStep,
} from './paletteTabs.ts'

const thread = (id: string, updated_at: string, extra: Record<string, unknown> = {}): Thread =>
  ({ id, project_id: 'p1', title: id, status: 'archived', pinned: false, updated_at, ...extra }) as unknown as Thread

test('the palette opens on Active, tabs in Active / Archived / All order', () => {
  expect(DEFAULT_PALETTE_TAB).toBe('active')
  expect(PALETTE_STATUS_TABS.map((tab) => tab.label)).toEqual(['Active', 'Archived', 'All'])
})

test('tab steps stop at either end instead of wrapping', () => {
  expect(nextPaletteStatusTab('active', 1)).toBe('archived')
  expect(nextPaletteStatusTab('archived', 1)).toBe('all')
  expect(nextPaletteStatusTab('all', 1)).toBe('all')
  expect(nextPaletteStatusTab('all', -1)).toBe('archived')
  expect(nextPaletteStatusTab('archived', -1)).toBe('active')
  expect(nextPaletteStatusTab('active', -1)).toBe('active')
})

test('Ctrl+Tab steps forward and Ctrl+Shift+Tab back; other Tab chords do not', () => {
  expect(paletteTabStep({ key: 'tab', modifiers: { ctrl: true } })).toBe(1)
  expect(paletteTabStep({ key: 'tab', modifiers: { ctrl: true, shift: true } })).toBe(-1)
  expect(paletteTabStep({ key: 'tab', modifiers: {} })).toBeNull()
  expect(paletteTabStep({ key: 'tab', modifiers: { shift: true } })).toBeNull()
  expect(paletteTabStep({ key: 'tab', modifiers: { ctrl: true, cmd: true } })).toBeNull()
  expect(paletteTabStep({ key: 'tab', modifiers: { ctrl: true, alt: true } })).toBeNull()
  expect(paletteTabStep({ key: 'n', modifiers: { ctrl: true } })).toBeNull()
})

test('the Active tab never lists an archived thread, local or remote', () => {
  const listed = [
    thread('a', '2026-12-01T00:00:00Z', { status: 'idle' }),
    thread('b', '2026-12-02T00:00:00Z'),
    thread('c', '2026-12-03T00:00:00Z', { status: 'running' }),
  ]
  expect(activePaletteThreads(listed).map((entry) => entry.id)).toEqual(['a', 'c'])
})

test('archived threads from several machines merge deduplicated, newest first, bounded', () => {
  const merged = mergeArchivedPaletteThreads([
    { thread: thread('old', '2026-12-01T00:00:00Z') },
    { thread: thread('new', '2026-12-03T00:00:00Z'), machineId: 'vps' },
    // The same machine answering twice (a cached list and a fresh one) lists once.
    { thread: thread('new', '2026-12-03T00:00:00Z'), machineId: 'vps' },
    // The same id on another machine is a different thread.
    { thread: thread('new', '2026-12-02T00:00:00Z') },
    { thread: thread('live', '2026-12-04T00:00:00Z', { status: 'idle' }), machineId: 'vps' },
    { thread: thread('child', '2026-12-04T00:00:00Z', { subagent: { kind: 'x' } }) },
    { thread: thread('inbound', '2026-12-04T00:00:00Z', { inbound: { machine_id: 'vps' } }) },
  ])
  expect(merged.map((entry) => `${entry.machineId ?? 'local'}:${entry.thread.id}`)).toEqual(['vps:new', 'local:new', 'local:old'])

  const many = Array.from({ length: 50 }, (_, i) => ({ thread: thread(`t${i}`, `2026-12-${String(i % 28 + 1).padStart(2, '0')}T00:00:00Z`) }))
  expect(mergeArchivedPaletteThreads(many)).toHaveLength(40)
  expect(mergeArchivedPaletteThreads(many, 5)).toHaveLength(5)
})

test('All mixes active and archived by activity; counts add up', () => {
  const mixed = byPaletteActivity([
    { id: 'active-old', updated_at: '2026-12-01T00:00:00Z' },
    { id: 'archived-new', updated_at: '2026-12-03T00:00:00Z' },
    { id: 'active-mid', updated_at: '2026-12-02T00:00:00Z' },
  ])
  expect(mixed.map((entry) => entry.id)).toEqual(['archived-new', 'active-mid', 'active-old'])
  expect(paletteStatusCounts(3, 2)).toEqual({ active: 3, archived: 2, all: 5 })
  expect(paletteStatusCounts(0, 0)).toEqual({ active: 0, archived: 0, all: 0 })
})

test('active message hits keep the snippet and jump on their own machine', () => {
  const local = thread('same', '2026-01-01', { status: 'idle' })
  const hit = { thread: local, matched_seq: 7, matched_item_id: 'msg', snippet: 'match in an old reply' }
  const matches = paletteMessageHits([
    hit,
    { ...hit, machineId: 'remote', matched_seq: 18 },
    { thread: { ...local, id: 'title' }, snippet: 'latest unrelated reply' },
    { ...hit, thread: thread('archived', '2026-01-01') },
    { ...hit, thread: thread('child', '2026-01-01', { status: 'idle', subagent: { kind: 'x' } }) },
  ])
  expect(matches.size).toBe(2)
  const rows = activePaletteThreads([local], matches)
  expect(rows.map((row) => row.machineId)).toEqual([undefined, 'remote'])
  expect(rows[0]).toBe(local)
  expect(activePaletteThreads([{ ...local, status: 'archived' }], matches)).toEqual([rows[1]])
  expect(matches.get('thread:same')).toEqual(hit)
  expect(matches.get('thread:remote:same')?.matched_seq).toBe(18)
})
