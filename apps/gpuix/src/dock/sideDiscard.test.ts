import { expect, test } from 'bun:test'
import { discardSideChat, isUnusedSideChat, registerSideChatClose, requestSideChatClose } from './sideDiscard.ts'

test('a discarded side chat archives first, then its pane closes', async () => {
  const order: string[] = []
  const done = await discardSideChat(
    async () => { order.push('archive'); return true },
    () => { order.push('close') },
  )
  expect(done).toBe(true)
  expect(order).toEqual(['archive', 'close'])
})

test('a refused archive keeps the side chat open', async () => {
  let closed = false
  const done = await discardSideChat(async () => false, () => { closed = true })
  expect(done).toBe(false)
  expect(closed).toBe(false)
})

test('a failed archive keeps the side chat open', async () => {
  let closed = false
  await expect(discardSideChat(
    async () => { throw new Error('offline') },
    () => { closed = true },
  )).rejects.toThrow('offline')
  expect(closed).toBe(false)
})

const marker = { kind: 'forked', sourceThreadId: 'main', sourceTurnId: 'turn' }
const loaded = (blocks: { kind: string; sourceThreadId?: string; sourceTurnId?: string }[]) => ({ loaded: true, blocks })

test('a side chat ending at its fork marker is unused, anything after it is not', () => {
  expect(isUnusedSideChat(loaded([{ kind: 'assistant' }, marker]), 'main', 'turn')).toBe(true)
  expect(isUnusedSideChat(loaded([marker, { kind: 'user' }]), 'main', 'turn')).toBe(false)
  expect(isUnusedSideChat(loaded([marker, { kind: 'settings_changed' }]), 'main', 'turn')).toBe(false)
  expect(isUnusedSideChat(loaded([]), 'main', 'turn')).toBe(false)
  expect(isUnusedSideChat({ loaded: false, blocks: [marker] }, 'main', 'turn')).toBe(false)
})

test('a marker from another parent or turn never proves a chat unused', () => {
  expect(isUnusedSideChat(loaded([marker]), 'other', 'turn')).toBe(false)
  expect(isUnusedSideChat(loaded([marker]), 'main', 'older')).toBe(false)
  expect(isUnusedSideChat(loaded([marker]), 'main', undefined)).toBe(false)
})

test('the registered pane takes its close over only for its own chat and machine', () => {
  let taken = 0
  const off = registerSideChatClose('main', 'side', 'remote', () => { taken++; return true })
  try {
    expect(requestSideChatClose('main', 'side', 'remote')).toBe(true)
    expect(requestSideChatClose('main', 'side')).toBe(false)
    expect(requestSideChatClose('main', 'other', 'remote')).toBe(false)
    expect(taken).toBe(1)
  } finally { off() }
  expect(requestSideChatClose('main', 'side', 'remote')).toBe(false)
})
