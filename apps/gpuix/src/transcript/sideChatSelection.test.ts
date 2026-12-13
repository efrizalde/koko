import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('side chat selections stay with one live fork and never send or leak into another draft', async () => {
  // Dock choices persist on process exit, so these interactions need their own data directory.
  const dir = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-side-selection-'))
  try {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'sideChatSelection.verify.ts')], {
      env: { ...process.env, KOKO_DATA_DIR: dir, KOKO_CLIENT_CONFIG_DIR: path.join(dir, 'config'), KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_URL: '', KOKO_TOKEN: '' },
      stdout: 'ignore', stderr: 'pipe',
    })
    const errors = await new Response(child.stderr).text()
    expect({ code: await child.exited, errors }).toEqual({ code: 0, errors: '' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
