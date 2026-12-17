// Run with bun scripts/composer-viewer.ts. Set the scratch environment before loading any desktop modules.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'koko-composer-viewer-'))
try {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/composer/viewer.fixture.tsx')], {
    env: {
      ...process.env, KOKO_DATA_DIR: dir, KOKO_GPUIX_CREDENTIALS_DIR: dir, KOKO_CLIENT_CONFIG_DIR: dir,
      KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_URL: 'ws://127.0.0.1:1/ws', KOKO_TOKEN: 'fixture',
      KOKO_APPEARANCE: '', GPUIX_BACKGROUND: '',
    },
    stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
  })
  process.exitCode = await child.exited
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
