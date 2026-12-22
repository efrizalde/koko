// Native verification of the wavy event lines (`events.fixture.tsx`): every row, the rewind ticket opening, and the real
// transcript with markers, a pause and a rewind between turns at each density. Light and dark. Screenshots go to
// $KOKO_VERIFY_OUTPUT.
//
//   bun src/transcript/events.verify.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? `${tmpdir()}/koko-event-lines`
mkdirSync(out, { recursive: true })

type Fixture = Awaited<ReturnType<typeof launchFixture>>
const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text as string[]
const settle = async (f: Fixture, ms = 700) => { for (let t = 0; t < ms; t += 50) { await Bun.sleep(10); await f.app.clock.fastForward(50) } }
const has = async (f: Fixture, text: string) => (await painted(f)).some((line) => line.includes(text))
async function until(f: Fixture, text: string, present = true, ms = 4000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if ((await has(f, text)) === present) return; await settle(f, 100) }
  throw new Error(`Timed out waiting for ${present ? '' : 'absence of '}painted text: ${text}\n${(await painted(f)).join('\n')}`)
}

async function launch(mode: string, theme: string) {
  const scratch = mkdtempSync(tmpdir() + '/gpuix-events-')
  const f = await launchFixture(import.meta.dir + '/events.fixture.tsx', {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '0', EVENTS_MODE: mode,
    KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
  })
  return { f, scratch }
}

async function rows(theme: string) {
  const { f, scratch } = await launch('rows', theme)
  try {
    await f.app.getByTestId('events-ready').waitFor({ timeoutMs: 30000 })
    await settle(f, 600)
    for (const text of ['New session', 'Ask before acting', 'Full access', 'Sonnet 5.5 · Medium', 'Opus 5.5 · High', 'Now on feat/login', 'Codex updated', 'Forked from “Expired login fallback”', 'Rewound 2 turns · files kept', '4 hours later', 'Where you left off', '2 delegated agents finished · 1 needs a look', 'Audit the expired-login redirect']) {
      assert.ok(await has(f, text), `painted: ${text}`)
    }
    // A long label ellipsizes inside the column: its toggle stays within its row, never pushing the row wider.
    const row = await f.app.getByTestId('harness-switch').bounds()
    const toggle = await f.app.getByTestId('harness-switch-toggle').bounds()
    assert.ok(toggle.x + toggle.width <= row.x + row.width, `long label fits its row: toggle right ${toggle.x + toggle.width} > row right ${row.x + row.width}`)
    await f.app.screenshot({ path: `${out}/events-1-rows-${theme}.png` })
    await f.app.getByTestId('rewound-toggle').click()
    await until(f, 'Taken out of the conversation:')
    await settle(f, 500)
    assert.ok(await has(f, '• Add a test for it.'), 'the ticket lists the removed prompts')
    await f.app.screenshot({ path: `${out}/events-2-rewind-open-${theme}.png` })
    await f.app.getByTestId('delegated-results-toggle').click()
    await until(f, 'Audit the expired-login redirect', false)
    console.log(`PASS rows ${theme}`)
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}

async function transcript(theme: string) {
  const { f, scratch } = await launch('transcript', theme)
  try {
    await f.app.getByTestId('events-ready').waitFor({ timeoutMs: 30000 })
    await until(f, 'Try a different approach')
    await settle(f, 600)
    for (const text of ['Sonnet 5.5 · Medium', 'Full access', 'Codex updated', '4 hours later', 'Rewound 2 turns · files kept']) assert.ok(await has(f, text), `painted: ${text}`)
    await f.app.screenshot({ path: `${out}/events-3-transcript-all-${theme}.png` })
    await f.app.getByTestId('density-important').click()
    await until(f, 'Codex updated', false)
    await until(f, '4 hours later', false)
    assert.ok(await has(f, 'Rewound 2 turns · files kept'), 'Important keeps the rewind')
    await f.app.getByTestId('density-none').click()
    await until(f, 'Rewound 2 turns', false)
    await until(f, 'Now on feat/login', false)
    await f.app.screenshot({ path: `${out}/events-4-transcript-none-${theme}.png` })
    await f.app.getByTestId('density-all').click()
    await until(f, '4 hours later')
    console.log(`PASS transcript ${theme}`)
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}

for (const theme of ['dark', 'light']) {
  await rows(theme)
  await transcript(theme)
}
process.exit(0)
