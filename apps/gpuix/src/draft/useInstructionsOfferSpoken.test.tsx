import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  beginInstructionsCreate,
  failInstructionsCreate,
  instructionsOfferEventId,
  queueInstructionsSpoken,
  resetInstructionsOfferSpoken,
  useInstructionsOfferSpoken,
} from './instructionsOfferSpoken.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The headless reconciler is internal to GPUIX and has no public import path.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

afterEach(resetInstructionsOfferSpoken)

const settle = async (ms: number) => {
  await Bun.sleep(ms)
  flushSync(() => {})
  await Bun.sleep(1)
  flushSync(() => {})
}

test('queued lines hold, one pane speaks, and hiding before the fill hands over', async () => {
  const attempt = beginInstructionsCreate('group-a')!
  failInstructionsCreate('group-a', attempt, 'Could not add the instructions.')
  queueInstructionsSpoken({ id: 'done:group-a:later', projectId: 'group-a', line: 'Created AGENTS.md in acme. New chats use them.' })

  let first = ''
  let second = ''
  let firstActive = true
  function First() {
    first = useInstructionsOfferSpoken('group-a', firstActive).spoken
    return null
  }
  function Second() {
    second = useInstructionsOfferSpoken('group-a', true).spoken
    return null
  }
  const root = createRoot({ applyBatch() { return [] } })
  try {
    flushSync(() => root.render(<><First /><Second /></>))
    await settle(80)
    expect([first, second].filter(Boolean)).toEqual(['Could not add the instructions.'])
    const filledAt = Date.now()
    await settle(250)
    expect([first, second].filter(Boolean)).toEqual(['Could not add the instructions.'])

    const deadline = Date.now() + 2000
    while ([first, second].includes('Could not add the instructions.') && Date.now() < deadline) await settle(25)
    expect(Date.now() - filledAt).toBeGreaterThanOrEqual(500)
    while (![first, second].includes('Created AGENTS.md in acme. New chats use them.') && Date.now() < deadline) await settle(25)
    expect([first, second].filter(Boolean)).toEqual(['Created AGENTS.md in acme. New chats use them.'])
  } finally {
    flushSync(() => root.render(null))
  }
})

test('a surface hiding before the fill does not speak from its exit', async () => {
  const line = 'Add shared instructions for this group? Agents start in acme.'
  queueInstructionsSpoken({ id: instructionsOfferEventId('group-a', ['AGENTS.md']), projectId: 'group-a', line })
  let spoken = ''
  let active = true
  let silence = () => {}
  function Probe() {
    const result = useInstructionsOfferSpoken('group-a', active)
    spoken = result.spoken
    silence = result.silence
    return null
  }
  const root = createRoot({ applyBatch() { return [] } })
  try {
    flushSync(() => root.render(<Probe />))
    silence()
    active = false
    flushSync(() => root.render(<Probe />))
    await settle(100)
    expect(spoken).toBe('')
    active = true
    flushSync(() => root.render(<Probe />))
    await settle(80)
    expect(spoken).toBe(line)
  } finally {
    flushSync(() => root.render(null))
  }
})
