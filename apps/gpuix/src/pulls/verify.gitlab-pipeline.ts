import assert from 'node:assert/strict'
import path from 'node:path'
import { launchFixture, waitForPainted } from '../requests/harness.ts'
import { actionFixture } from './verify.fixture.ts'

const fixture = actionFixture({ gitlab: true })
const { app, close } = await launchFixture(path.join(import.meta.dir, '../main.tsx'), {
  ...fixture.env, KOKO_WINDOW_SIZE: '1280x820',
})
const click = async (id: string) => {
  const element = app.getByTestId(id)
  await element.waitFor({ timeoutMs: 10000 }).catch(error => { throw new Error(`Couldn't find ${id}`, { cause: error }) })
  await element.click()
}

try {
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
  await click('rail-pulls')
  await app.getByTestId('pr-row-108').waitFor({ timeoutMs: 10000 })
  await click('pulls-tab-actions')
  await app.getByTestId('page-actions').waitFor({ timeoutMs: 10000 })
  await click('actions-bead-35580')
  await waitForPainted(app, '4 of 6 jobs complete')
  for (const stage of ['package', 'checks', 'production', 'external']) await waitForPainted(app, stage)
  const [pack, lint, test, deploy] = await Promise.all([10, 20, 21, 30].map(id => app.getByTestId(`actions-node-${id}`).bounds()))
  assert.ok(pack.x < lint.x && lint.x < deploy.x)
  assert.equal(lint.x, test.x)
  assert.ok(lint.y < test.y)
  await app.getByTestId('actions-log-lines').waitFor({ timeoutMs: 10000 })
  assert.ok(fixture.params.some(p => p.method === 'github.actions.log' && p.params.job_id === 21))
  assert.equal(await app.getByTestId('actions-attempts').count(), 0)
  assert.equal(await app.getByTestId('actions-steps').count(), 0)
  await click('actions-node-30')
  await waitForPainted(app, 'Start this job manually on GitLab.')
  await click('actions-node-31')
  await waitForPainted(app, 'Open downstream pipeline')
  await click('actions-node-40')
  await waitForPainted(app, 'Open external job')
  assert.ok(!fixture.params.some(p => p.method === 'github.actions.log' && [30, 31, 40].includes(Number(p.params.job_id))))

  const screenshot = process.env.KOKO_VERIFY_SCREENSHOT
  if (screenshot) await app.screenshot({ path: screenshot })
  await click('actions-dispatch-open')
  await waitForPainted(app, 'Run pipeline')
  const run = app.getByTestId('actions-dispatch-run')
  await run.waitFor()
  await run.click()
  await waitForPainted(app, 'Select a pipeline')
  assert.equal(fixture.actions.at(-1)?.workflow, '0')
  console.log('PASS GitLab stage graph, running trace, manual and trigger jobs, and pipeline dispatch')
} finally {
  await close()
  fixture.close()
}
