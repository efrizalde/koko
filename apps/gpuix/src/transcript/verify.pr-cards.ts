/**
 * Pull request cards under turns (#297 §6), mock RPC only: an open pull request that is ready to merge, a merged one, one with
 * failing checks, one whose detail fails because gh is missing (the Problem row with its install fix, never the raw text), then a
 * draft, one with checks still running, a closed one, one with no checks and one with conflicts.
 * Merge asks first and sends `github.pr.action` with the head it showed. `bun src/transcript/verify.pr-cards.ts [--light]`
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { captureWindow } from './live.ts'
import { actionFixture } from '../pulls/verify.fixture.ts'

const mode = process.argv.includes('--light') ? 'light' : 'dark'
const out = process.env.KOKO_VERIFY_OUTPUT ?? path.join(import.meta.dir, '../../../../.koko-artifacts/pr-cards')
mkdirSync(out, { recursive: true })
const fixture = actionFixture({ prCards: true })
const f = await launchFixture(path.join(import.meta.dir, '../main.tsx'), { ...fixture.env, KOKO_APPEARANCE: mode, KOKO_WINDOW_SIZE: process.env.KOKO_WINDOW_SIZE ?? '1180x1076' })
const a = f.app
const shot = async (name: string) => { const file = path.join(out, `${name}-${mode}.png`); try { captureWindow(f.pid, file) } catch { await a.screenshot({ path: file }) }; console.log(`[pr-cards] ${file}`) }
const painted = async () => (await a.call('getPaintedText', {})).text.join('\n')
try {
  await a.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
  await a.getByTestId('pr-card-problem').waitFor({ timeoutMs: 15000 })
  await Bun.sleep(800)
  await shot('pr-cards')
  let text = await painted()
  // The first turn's cards are above the fold: scroll up for them (and for Merge, on the first card).
  for (let i = 0; i < 8; i++) { await a.getByTestId('app-ready').wheel(0, 600); await Bun.sleep(120) }
  await Bun.sleep(600)
  await shot('pr-cards-top')
  text += '\n' + await painted()
  assert.match(text, /Preserve reading position while streaming/)
  for (const words of [/6 passed/, /Approved/, /Address review on the reading-position fix/, /Merged/, /2 failing/, /Needs review/, /Install GitHub CLI/,
    /Draft/, /3 running/, /Changes requested/, /Closed/, /Has conflicts/, /fix\/reading-position → main/, /\+240/]) assert.match(text, words)
  assert.doesNotMatch(text, /program not found|RpcCallError/, 'the raw error stays behind Show details')
  assert.doesNotMatch(text, /No checks reported/, 'a pull request without checks says nothing about them')
  assert.equal(await a.getByTestId('pr-card').count(), 9, 'one card per linked pull request')
  assert.equal(await a.getByTestId('pr-card-checks').count(), 4, 'only open pull requests with checks draw the checks bar')
  assert.equal(await a.getByTestId('pr-card-merge').count(), 1, 'only the ready pull request offers Merge')

  const details = fixture.calls.filter(m => m === 'github.pr.detail').length
  // The menu beside Merge lists every method; picking one asks to merge that way.
  await a.getByTestId('pr-card-merge-menu').click()
  for (const m of ['merge', 'squash', 'rebase']) await a.getByTestId(`pr-card-merge-${m}`).waitFor({ timeoutMs: 5000 })
  await Bun.sleep(300)
  await shot('pr-card-merge-menu')
  await a.getByTestId('pr-card-merge-rebase').click()
  await a.getByTestId('pr-card-confirm').waitFor({ timeoutMs: 5000 })
  assert.match(await painted(), /Rebase and merge #108/, 'the confirm names the picked method')
  await Bun.sleep(300)
  await shot('pr-card-merge-confirm')
  await a.getByTestId('pr-card-confirm-submit').click()
  await Bun.sleep(800)
  const merge = fixture.actions.find(x => x.action === 'merge')
  assert.ok(merge, 'Merge sends github.pr.action')
  assert.equal(merge.number, 108)
  assert.equal(merge.head_sha, '1234567890abcdef')
  assert.equal(merge.merge_method, 'rebase', 'the merge uses the method picked from the menu')
  assert.ok(fixture.calls.filter(m => m === 'github.pr.detail').length > details, 'the card reads the pull request again after merging')
  await a.getByTestId('pr-card-title-acme/app#108').click()
  await a.getByTestId('tab-body-pr:pages-fixture:108').getByTestId('pr-detail').waitFor({ timeoutMs: 5000 })
  assert.equal(await a.getByTestId('draft').count(), 0, 'Clicking the title leaves the conversation in its tab group')
  console.log(`[pr-cards] ok (${mode})`)
} finally {
  await a.close().catch(() => {})
  fixture.close()
}
