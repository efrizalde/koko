// Native verification of compaction in the chat (`compaction.fixture.tsx`): a harness compaction is one row that shimmers
// while it runs and settles into its sizes and saving, then an event line between turns once its turn ends; background and
// idle compactions share the glyph, sizes and saving, and the idle card draws the drop to scale. Light and dark.
// Screenshots go to $KOKO_VERIFY_OUTPUT.
//
//   bun src/transcript/compaction.verify.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? path.join(tmpdir(), 'koko-chat-compaction-verify')
mkdirSync(out, { recursive: true })

type Fixture = Awaited<ReturnType<typeof launchFixture>>
const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text as string[]
const settle = async (f: Fixture, ms = 700) => { for (let t = 0; t < ms; t += 50) { await Bun.sleep(10); await f.app.clock.fastForward(50) } }
const has = async (f: Fixture, text: string) => (await painted(f)).some((line) => line.includes(text))
async function until(f: Fixture, text: string, present = true, ms = 8000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if ((await has(f, text)) === present) return; await settle(f, 100) }
  throw new Error(`Timed out waiting for ${present ? '' : 'absence of '}painted text: ${text}\n${(await painted(f)).join('\n')}`)
}

async function scene(name: string, theme: string, check: (f: Fixture) => Promise<void>) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-chat-compaction-'))
  const f = await launchFixture(import.meta.dir + '/compaction.fixture.tsx', {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '0', COMPACTION_SCENE: name,
    KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
  })
  try {
    await f.app.getByTestId('compaction-ready').waitFor({ timeoutMs: 30000 })
    await settle(f, 900)
    await check(f)
  } finally {
    await f.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}

for (const theme of ['dark', 'light']) {
  await scene('settled', theme, async (f) => {
    // The mid-turn compaction left the work tree for an event line after its turn: one line, sizes and saving, no raw words.
    await until(f, 'Context compacted')
    for (const text of ['312K', '38K', '−88%', 'Compacted in the background', '180K', '42K', '−77%', 'Compacted while you were away', '−81%', '128K', '21K', '−84%']) {
      assert.ok(await has(f, text), `painted: ${text}`)
    }
    for (const text of ['compacting context', 'Context compacted to 38000 tokens', 'Compacted in the background: 180K']) {
      assert.ok(!(await has(f, text)), `no longer painted: ${text}`)
    }
    await f.app.screenshot({ path: `${out}/chat-compaction-settled-${theme}.png` })
    await f.app.getByTestId('idle-compaction-toggle-t3').click()
    await f.app.getByTestId('idle-compaction-meter-t3').waitFor()
    await until(f, 'left of 1M')
    for (const text of ['46K', 'now', '241K', 'before', '759K']) assert.ok(await has(f, text), `painted in the meter: ${text}`)
    assert.ok(!(await has(f, 'After')), 'one bar, not a Before and an After row')
    await settle(f, 600)
    await f.app.screenshot({ path: `${out}/chat-compaction-idle-card-${theme}.png` })
  })
  await scene('running', theme, async (f) => {
    await f.app.getByTestId('harness-compaction-running').waitFor()
    await settle(f, 500)
    await f.app.screenshot({ path: `${out}/chat-compaction-running-${theme}.png` })
  })
  await scene('landed', theme, async (f) => {
    await f.app.getByTestId('harness-compaction-done').waitFor()
    await until(f, '−82%')
    assert.ok(!(await has(f, 'Automatically compacting context')), 'the start folded into the finished row')
    await settle(f, 500)
    await f.app.screenshot({ path: `${out}/chat-compaction-landed-${theme}.png` })
  })
}

console.log(`compaction chat verification passed; screenshots in ${out}`)
