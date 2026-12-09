// Collapsing a pending request folds it to a bar without answering it: the
// store is keyed by request id, so a new request always surfaces expanded.
import { expect, test } from 'bun:test'
import { collapsedBarLabel, createCollapseStore } from './collapse.ts'

test('collapse and expand round-trip per request', () => {
  const store = createCollapseStore()
  expect(store.isCollapsed('a')).toBe(false)
  store.collapse('a')
  expect(store.isCollapsed('a')).toBe(true)
  // A different request is unaffected: new requests surface normally.
  expect(store.isCollapsed('b')).toBe(false)
  store.expand('a')
  expect(store.isCollapsed('a')).toBe(false)
})

test('forgetting a resolved request clears its collapsed state', () => {
  const store = createCollapseStore()
  store.collapse('a')
  store.forget('a')
  expect(store.isCollapsed('a')).toBe(false)
})

test('subscribers hear only real changes', () => {
  const store = createCollapseStore()
  let heard = 0
  const off = store.subscribe(() => { heard++ })
  store.collapse('a')
  store.collapse('a')
  store.expand('a')
  store.expand('a')
  store.forget('a')
  expect(heard).toBe(2)
  off()
  store.collapse('a')
  expect(heard).toBe(2)
})

test('the bar names what is waiting and how many', () => {
  expect(collapsedBarLabel('Claude has a question', 1)).toBe('Claude has a question · hidden while you read')
  expect(collapsedBarLabel('Claude needs your input', 3)).toBe('Claude needs your input · 3 waiting, hidden while you read')
})
