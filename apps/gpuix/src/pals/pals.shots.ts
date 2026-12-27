// Evidence captures of Koko Pals: `bun src/pals/pals.shots.ts`. Writes `<SHOT_OUT>/<state>-<light|dark>.png` for the sidebar
// section beside the settings drawer, and the drawer deep-linked to Memory, Model, Chat apps and Lifecycle.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.SHOT_OUT ?? path.resolve('pals-shots')
const scratchRoot = process.env.SHOT_SCRATCH ?? out
mkdirSync(out, { recursive: true })
const STATES: Record<string, { mode: string; page?: string }> = {
  both: { mode: 'both' },
  sidebar: { mode: 'sidebar' },
  floating: { mode: 'floating' },
  'floating-working': { mode: 'floating-working' },
  'pal-chat': { mode: 'pal-chat' },
  'group-chat': { mode: 'group-chat' },
  'pal-detail': { mode: 'pal-detail' },
  'pal-detail-tabs': { mode: 'pal-detail-tabs' },
  empty: { mode: 'empty' },
  create: { mode: 'create' },
  memory: { mode: 'drawer', page: 'memory' },
  model: { mode: 'drawer', page: 'model' },
  'heartbeat-chat': { mode: 'pal-chat', page: 'heartbeat-chat' },
  heartbeat: { mode: 'drawer', page: 'heartbeat' },
  lifecycle: { mode: 'drawer', page: 'lifecycle' },
  'chat-apps': { mode: 'drawer', page: 'chat-apps' },
}
const states = (process.env.SHOT_STATES ?? Object.keys(STATES).join(',')).split(',')
for (const appearance of ['light', 'dark']) for (const state of states) {
  const scenario = STATES[state]
  if (!scenario) continue
  const scratch = mkdtempSync(path.join(scratchRoot, 'gpuix-pals-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'pals.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: appearance, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_OPAQUE: '1', KOKO_NO_ACTIVATE: '1',
    PALS_FIXTURE: scenario.mode, PALS_FIXTURE_PAGE: scenario.page ?? '',
  })
  try {
    await fixture.app.getByTestId('fixture-ready').waitFor({ timeoutMs: 60000 })
    await new Promise((r) => setTimeout(r, 1200))
    await fixture.app.screenshot({ path: path.join(out, `${state}-${appearance}.png`) })
    console.log('shot', state, appearance)
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
