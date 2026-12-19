import { expect, test } from 'bun:test'
import type { Pal, PalPackageSummary } from '../../../../../packages/koko-client/src/types.ts'
import {
  activityAgo,
  computerChoices,
  emptyStateLine,
  gapSummary,
  moveSummary,
  moveTargets,
  newPalLabel,
  packageAsks,
  packageContents,
  palsEmptyState,
  routineLine,
  selectedChoice,
  showComputerFilter,
  updateSummary,
} from './logic.ts'

function pal(id: string, patch: Partial<Pal> = {}): Pal {
  return {
    id,
    profile: { name: id, description: '', avatar: { kind: 'emoji', emoji: '🙂' }, soul: '', user_context: '', system_prompt: '', capabilities: { memory: true, tasks: true, automations: true, own_skills: true, model: {} } },
    version: 1,
    status: 'active',
    home_dir: '',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...patch,
  }
}

test('the computer filter shows only while another computer publishes Pals', () => {
  const local = { name: 'This Mac', pals: [pal('mira')] }
  const quiet = computerChoices(local, [{ machineId: 'b', name: 'Studio', pals: [] }, { machineId: 'c', name: 'Laptop', pals: null }], null)
  expect(quiet.map((choice) => choice.name)).toEqual(['This Mac'])
  expect(showComputerFilter(quiet)).toBe(false)

  const busy = computerChoices(local, [{ machineId: 'b', name: 'Studio', pals: [pal('nova', { attention: { reason: 'auth', message: 'Sign in', at: '' } }), pal('iris', { hidden: true })] }], null)
  expect(showComputerFilter(busy)).toBe(true)
  expect(busy[1]).toEqual({ machineId: 'b', name: 'Studio', count: 1, waiting: true })
})

test('a selected computer with no Pals stays in the filter and New Pal names it', () => {
  const local = { name: 'This Mac', pals: [pal('mira')] }
  const choices = computerChoices(local, [{ machineId: 'b', name: 'Studio', pals: [] }], 'b')
  expect(choices.length).toBe(2)
  const chosen = selectedChoice(choices, 'b')
  expect(newPalLabel(chosen)).toBe('New Pal on Studio')
  expect(newPalLabel(selectedChoice(choices, 'gone'))).toBe('New Pal')
})

test('empty states tell nobody here from only the built-in Pal', () => {
  expect(palsEmptyState([])).toBe('nobody')
  expect(palsEmptyState([pal('koko', { built_in: true })])).toBe('built-in-only')
  expect(palsEmptyState([pal('koko', { built_in: true }), pal('mira')])).toBeNull()
  expect(emptyStateLine('nobody', 'Studio')).toBe('No Pals on Studio yet')
  expect(emptyStateLine('built-in-only', 'Studio', 'Koko')).toBe('Only Koko lives on Studio')
})

test('move targets are the other members, ready ones first', () => {
  const targets = moveTargets(
    [
      { machineId: 'a', name: 'This Mac', offline: false, member: true, features: ['pals.transfer.v1'] },
      { machineId: 'b', name: 'Studio', offline: true, member: true },
      { machineId: 'c', name: 'Laptop', offline: false, member: true, features: ['network.v1'] },
      { machineId: 'd', name: 'Desk', offline: false, member: true, features: ['pals.transfer.v1'] },
      { machineId: 'e', name: 'Saved', offline: false, member: false },
    ],
    'a',
    'pals.transfer.v1',
  )
  expect(targets.map((target) => [target.name, target.ready, target.reason ?? ''])).toEqual([
    ['Desk', true, ''],
    ['Laptop', false, 'Update Koko there first'],
    ['Studio', false, 'Offline'],
  ])
})

test('a package says what it brings and asks for', () => {
  const summary: PalPackageSummary = {
    package_id: 'pal-scout', package_version: '1.0.0', format_version: 1, name: 'Scout',
    capabilities: { memory: true, tasks: false, automations: true, own_skills: false },
    skills: [{ slug: 'find', name: 'Find', files: 1 }], knowledge: ['Sources'], memories: 1, includes_user_context: true,
    file_count: 3, content_bytes: 300,
  }
  expect(packageAsks(summary)).toEqual(['Keeps its own memory', 'Proposes routines for you to approve'])
  expect(packageContents(summary)).toEqual(['1 skill: Find', '1 knowledge document: Sources', '1 memory', 'What the Pal knew about the person who exported it'])
  expect(routineLine({ name: 'Morning note', prompt: 'p', timing: { kind: 'daily', time: '09:00' } }, () => 'every day at 9:00 AM')).toBe('Morning note, every day at 9:00 AM')
})

test('gaps, moves and updates read as one short line', () => {
  expect(gapSummary([])).toBeUndefined()
  expect(gapSummary([{ kind: 'skill', item: 'skills/huge', reason: 'It is too large.' }])).toBe('Left out skills/huge. It is too large.')
  const moved = moveSummary('Mira', { machine_id: 'b', machine_name: 'Studio', pal_id: 'p', carried_messages: 2 })
  expect(moved.title).toBe('Mira now lives on Studio')
  expect(moved.description).toBe('2 recent messages went along. The earlier conversation stays here as a chat.')
  expect(updateSummary(['soul'], ['description'], 2)).toBe('1 change applied, 1 edit of yours kept, 2 new routines, off until you turn them on.')
  expect(activityAgo('2026-12-19T10:00:00Z', Date.parse('2026-12-19T12:00:00Z'))).toBe('2h')
  expect(activityAgo(undefined)).toBe('')
})
