/**
 * A failed Bitbucket check opens its pipeline steps and log on the pull request page, and re-run opens the new pipeline.
 * Mock RPC only: nothing reaches Bitbucket.
 *   KOKO_VERIFY_OUTPUT=<dir> bun src/pulls/verify.bitbucket-pipeline.ts [--light]
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { launchFixture, waitForPainted } from '../requests/harness.ts'
import { actionFixture } from './verify.fixture.ts'

const mode = process.argv.includes('--light') ? 'light' : 'dark'
const out = process.env.KOKO_VERIFY_OUTPUT
if (out) mkdirSync(out, { recursive: true })
const fixture = actionFixture({ bitbucket: true, remote: 'bitbucket.org/team/api' })
const f = await launchFixture(path.join(import.meta.dir, '../main.tsx'), { KOKO_WINDOW_SIZE: '1280x820', ...fixture.env, KOKO_APPEARANCE: mode })
const a = f.app
const shot = async (name: string) => { if (out) await a.screenshot({ path: `${out}/${name}-${mode}.png` }) }
try {
  await a.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
  await a.getByTestId('rail-pulls').waitFor({ timeoutMs: 10000 })
  await a.getByTestId('rail-pulls').click()
  await a.getByTestId('pr-row-108').waitFor({ timeoutMs: 10000 })
  await a.getByTestId('pr-row-108').click()
  await a.getByTestId('pr-checks').waitFor({ timeoutMs: 10000 })
  await Bun.sleep(800)
  await shot('bitbucket-pr-checks')
  const rows = (await a.getByTestId('pr-check-row').all()).filter(node => node.bounds).sort((x, y) => x.bounds!.y - y.bounds!.y)
  assert.equal(rows.length, 2, 'the PR page lists its checks')
  await a.mouse.click({ x: rows[0]!.bounds!.x + 40, y: rows[0]!.bounds!.y + 12 })
  await a.getByTestId('pr-pipeline').waitFor({ timeoutMs: 10000 })
  await waitForPainted(a, 'Pipeline #42')
  await a.getByTestId('actions-log-lines').waitFor({ timeoutMs: 10000 })
  assert.ok(fixture.params.some(p => p.method === 'github.actions.run' && p.params.run_id === 42 && p.params.head_sha === '1234567890abcdef'), 'the pipeline was verified against the check commit')
  assert.ok(fixture.params.some(p => p.method === 'github.actions.log' && p.params.run_id === 42 && p.params.job_id === 2), 'the failed step log was read')
  await Bun.sleep(800)
  await shot('bitbucket-pipeline-log')
  await a.getByTestId('actions-rerun-failed').click()
  await waitForPainted(a, 'Pipeline #43')
  assert.ok(fixture.actions.some(x => x.method === 'github.actions.action' && x.action === 'rerun_failed' && x.run_id === 42 && x.head_sha === '1234567890abcdef'), 're-run named the verified pipeline and commit')
  await Bun.sleep(800)
  await shot('bitbucket-pipeline-rerun')
  console.log('PASS Bitbucket check log and re-run on the pull request page')
} catch (error) { console.log(f.diagnostics()); throw error } finally { await f.close(); fixture.close() }
