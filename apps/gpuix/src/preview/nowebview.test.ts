import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
test('without an embedded web view a preview opens in the browser and releases its tickets', async () => {
 const dir = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-preview-'))
 try {
  const child = Bun.spawn(['bun', path.join(import.meta.dir, 'nowebview.verify.ts')], { env: { ...process.env, KOKO_GPUIX_NO_WEBVIEW: '1', KOKO_DATA_DIR: dir, KOKO_CLIENT_CONFIG_DIR: path.join(dir, 'config') }, stdout: 'pipe', stderr: 'pipe' })
  const output = await new Response(child.stderr).text()
  expect(await child.exited, output).toBe(0)
 } finally { rmSync(dir, { recursive: true, force: true }) }
})
