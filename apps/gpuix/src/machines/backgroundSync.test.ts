// Background sync (#655): Full is the default, Light defers a background
// computer's terminal link until it is shown, and neither switching to Light
// nor hiding a computer ever closes a link that is already open.
import { expect, test } from 'bun:test'
import { parseBackgroundSyncMode, TerminalLinkGate } from './backgroundSync.ts'

test('only a saved light reads as Light; Full is the default', () => {
  expect(parseBackgroundSyncMode('light')).toBe('light')
  expect(parseBackgroundSyncMode('full')).toBe('full')
  expect(parseBackgroundSyncMode(undefined)).toBe('full')
  expect(parseBackgroundSyncMode('LIGHT')).toBe('full')
  expect(parseBackgroundSyncMode({})).toBe('full')
})

test('Full links every computer, including ones that connect later', () => {
  const gate = new TerminalLinkGate('full')
  gate.setMachines(['here', 'desk'], 'here')
  expect(gate.isLinked('here')).toBe(true)
  expect(gate.isLinked('desk')).toBe(true)
  gate.setMachines(['here', 'desk', 'laptop'], 'here')
  expect(gate.isLinked('laptop')).toBe(true)
})

test('Light links this computer only until another is shown, then keeps it', () => {
  const gate = new TerminalLinkGate('light')
  gate.setMachines(['here', 'desk', 'laptop'], 'here')
  expect(gate.isLinked('here')).toBe(true)
  expect(gate.isLinked('desk')).toBe(false)
  expect(gate.isLinked('laptop')).toBe(false)
  // A computer that connects under Light, never shown, holds no link.
  gate.setMachines(['here', 'desk', 'laptop', 'server'], 'here')
  expect(gate.isLinked('server')).toBe(false)
  gate.markShown(['desk'])
  expect(gate.isLinked('desk')).toBe(true)
  // Hiding it again (nothing shown now) does not tear the link down.
  gate.markShown([])
  gate.setMachines(['here', 'desk', 'laptop', 'server'], 'here')
  expect(gate.isLinked('desk')).toBe(true)
  expect(gate.isLinked('laptop')).toBe(false)
})

test('switching Full to Light closes no open link; back to Full starts only the missing', () => {
  const gate = new TerminalLinkGate('full')
  gate.setMachines(['here', 'desk'], 'here')
  gate.setMode('light')
  expect(gate.isLinked('desk')).toBe(true)
  // New computers under Light still wait to be shown.
  gate.setMachines(['here', 'desk', 'laptop'], 'here')
  expect(gate.isLinked('laptop')).toBe(false)
  const before = new Set(gate.linkedIds())
  gate.setMode('full')
  expect(gate.isLinked('laptop')).toBe(true)
  // What was linked stayed linked: Full only added the missing one.
  for (const id of before) expect(gate.isLinked(id)).toBe(true)
  expect([...gate.linkedIds()].filter((id) => !before.has(id))).toEqual(['laptop'])
})

test('one computer is linked in either mode, and a removed computer is forgotten', () => {
  const gate = new TerminalLinkGate('light')
  gate.setMachines(['here'], 'here')
  expect(gate.isLinked('here')).toBe(true)
  gate.setMachines(['here', 'desk'], 'here')
  gate.markShown(['desk'])
  expect(gate.isLinked('desk')).toBe(true)
  gate.setMachines(['here'], 'here')
  expect(gate.isLinked('desk')).toBe(false)
  // Re-added under Light: unshown again, no link until shown.
  gate.setMachines(['here', 'desk'], 'here')
  expect(gate.isLinked('desk')).toBe(false)
})

test('shown before it connects does not link a computer that arrives later under Light', () => {
  const gate = new TerminalLinkGate('light')
  gate.setMachines(['here'], 'here')
  gate.markShown(['desk'])
  gate.setMachines(['here', 'desk'], 'here')
  expect(gate.isLinked('desk')).toBe(false)
})
