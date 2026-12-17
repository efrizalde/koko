// Native verification of word-level diff changes (`word-diff.fixture.tsx`):
// the unified and side-by-side layouts with the toggle off and on, light
// and dark. Screenshots go to $KOKO_VERIFY_OUTPUT.
//
//   KOKO_VERIFY_OUTPUT=<dir> bun src/dock/word-diff.verify.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { launchFixture, waitForPainted } from '../requests/harness.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/koko-word-diff'
mkdirSync(out, { recursive: true })

for (const theme of ['dark', 'light']) {
  for (const mode of ['off', 'on']) {
    const scratch = mkdtempSync(tmpdir() + '/gpuix-word-diff-')
    const f = await launchFixture(import.meta.dir + '/word-diff.fixture.tsx', {
      GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, WORD_DIFF: mode,
      KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
    })
    try {
      await f.app.getByTestId('word-diff-ready').waitFor({ timeoutMs: 30000 })
      await waitForPainted(f.app, 'Welcome')
      const painted = (await f.app.call('getPaintedText', {})).text.join('\n')
      assert.ok(painted.includes('greeting'), 'the patch paints')
      if (mode === 'on') assert.equal(await f.app.getByTestId('dock-word-diff-src/greeting.ts').count(), 1, 'the word body renders when on')
      else assert.equal(await f.app.getByTestId('dock-native-diff-src/greeting.ts').count(), 1, 'the native body renders when off')
      await f.app.screenshot({ path: `${out}/word-diff-${mode}-${theme}.png` })
      console.log(`ok ${theme} ${mode}`)
    } finally {
      await f.close()
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}
console.log('PASS word diff: unified and split, off and on, light and dark')
