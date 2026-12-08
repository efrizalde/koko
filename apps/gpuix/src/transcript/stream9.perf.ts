// CPU / footprint / GPU of a streaming answer (caret + fade), as `perf/sample.ts` reports them.
// 10 s warm-up, then 15 s. Window in the background; no screenshots.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { launchFixture } from '../requests/harness.ts'
const exec = promisify(execFile)
// `KOKO_STREAM_EFFECTS=0` measures the same stream without caret and fade, `caret` with the caret only.
const effects = process.env.KOKO_STREAM_EFFECTS ?? '1'
for (const reduced of (process.env.PERF_REDUCED ?? '0,1').split(',')) {
  const scratch = mkdtempSync(tmpdir() + '/gpuix-stream9perf-')
  const f = await launchFixture(import.meta.dir + '/stream.fixture.tsx', { GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: 'dark', KOKO_REDUCED_MOTION: reduced, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_URL: '', KOKO_TOKEN: '', KOKO_STREAM_EFFECTS: effects, ...(process.env.KOKO_FULL_RATE ? { KOKO_FULL_RATE: '1' } : {}) })
  try {
    await f.app.getByTestId('stream-ready').waitFor({ timeoutMs: 30000 })
    await Bun.sleep(10000)
    const result = await exec('bun', ['perf/sample.ts', '15', `stream-reduced${reduced}=${f.pid}`])
    console.log(`reduced motion ${reduced}; KOKO_STREAM_EFFECTS=${effects}; KOKO_FULL_RATE=${process.env.KOKO_FULL_RATE ?? 'unset'}\n${result.stdout}`)
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}
process.exit(0)
