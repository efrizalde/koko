import { expect, test } from 'bun:test'
import { checkoutLabel, defaultOrder, defaults, resolveHidden, sectionHidden, sectionOrder } from './detailLayout.ts'

test('a saved layout keeps custom order and appends newly introduced sections exactly once', () => {
  const ids = sectionOrder(['notes', 'removed', 'notes', 'editor'])
  expect(ids.slice(0, 2)).toEqual(['notes', 'editor'])
  expect(ids.slice(2)).toContain('sideChats')
  expect(ids.sort()).toEqual([...defaultOrder].sort())
})

test('the combined row expands to the pair where it sat in the saved order', () => {
  const ids = sectionOrder(['notes', 'workspace', 'editor'])
  expect(ids.slice(0, 4)).toEqual(['notes', 'environment', 'worktree', 'editor'])
  expect(ids.sort()).toEqual([...defaultOrder].sort())
})

test('a layout that already split the pair keeps each row where it was put', () => {
  const ids = sectionOrder(['worktree', 'notes', 'environment'])
  expect(ids.slice(0, 3)).toEqual(['worktree', 'notes', 'environment'])
})

test('hiding the combined row starts both new rows hidden', () => {
  expect(sectionHidden({ workspace: true, notes: true })).toEqual({ environment: true, worktree: true, notes: true })
  expect(sectionHidden({ workspace: false })).toEqual({ environment: false, worktree: false })
})

test('a row the saved layout already names keeps its own hidden choice', () => {
  expect(sectionHidden({ workspace: true, worktree: false })).toEqual({ environment: true, worktree: false })
  expect(sectionHidden({ environment: true })).toEqual({ environment: true })
  expect(sectionHidden(null)).toEqual({})
  expect(sectionHidden({ workspace: 'yes', notes: 1 })).toEqual({})
})

test('the checkout row names the worktree folder, and a plain folder reads Local checkout', () => {
  expect(checkoutLabel('/home/ada/.koko/worktrees/repo/abc123')).toBe('abc123')
  expect(checkoutLabel('/home/ada/.koko/worktrees/repo/abc123/')).toBe('abc123')
  expect(checkoutLabel('C:\\Users\\ada\\worktrees\\abc123')).toBe('abc123')
  expect(checkoutLabel(null)).toBe('Local checkout')
  expect(checkoutLabel(undefined)).toBe('Local checkout')
})

test('Git actions starts hidden for a fresh layout and for a saved layout that never chose it', () => {
  expect(resolveHidden(undefined).gitActions).toBe(true)
  expect(resolveHidden({}).gitActions).toBe(true)
  // An older layout saved other rows, including the old defaults, but nothing for Git actions.
  expect(resolveHidden({ usage: true, machineLoad: true, notes: true }).gitActions).toBe(true)
  expect(resolveHidden({ workspace: true }).gitActions).toBe(true)
})

test('a saved Git actions choice wins either way', () => {
  expect(resolveHidden({ gitActions: false }).gitActions).toBe(false)
  expect(resolveHidden({ gitActions: true }).gitActions).toBe(true)
})

test('no other row default changes', () => {
  expect(defaults).toEqual({ usage: true, machineLoad: true, gitActions: true })
  const fresh = resolveHidden(undefined)
  for (const id of ['branch', 'changes', 'repository', 'pullRequest'] as const) expect(fresh[id]).toBeUndefined()
})
