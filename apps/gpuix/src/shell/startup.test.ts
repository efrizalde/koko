import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
test('saved-thread hydration starts alongside list loading', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-startup-test-'))
  try {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'verify.startup.ts')], {
      env: { ...process.env, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_URL: 'ws://127.0.0.1:1/ws', KOKO_TOKEN: 'fixture', KOKO_GPUIX_ENVIRONMENT: 'local' }, stdout: 'pipe', stderr: 'pipe',
    })
    const code = await child.exited, errors = await new Response(child.stderr).text()
    expect({ code, errors }).toEqual({ code: 0, errors: '' })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('an unchanged warm restore does not rewrite its transcript cache', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-cache-write-test-'))
  try {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'verify.cacheWrite.ts')], {
      env: { ...process.env, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_URL: 'ws://127.0.0.1:1/ws', KOKO_TOKEN: 'fixture', KOKO_GPUIX_ENVIRONMENT: 'local' }, stdout: 'pipe', stderr: 'pipe',
    })
    const code = await child.exited, errors = await new Response(child.stderr).text()
    expect({ code, errors }).toEqual({ code: 0, errors: '' })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('hidden sessions drop speculative history and do not prime in the background', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-history-retention-test-'))
  try {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'verify.history-retention.ts')], {
      env: { ...process.env, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_URL: 'ws://127.0.0.1:1/ws', KOKO_TOKEN: 'fixture', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_HISTORY_PREFETCH: '1', KOKO_STARTUP_TRACE: '0' }, stdout: 'pipe', stderr: 'pipe',
    })
    const code = await child.exited, errors = await new Response(child.stderr).text()
    expect({ code, errors }).toEqual({ code: 0, errors: '' })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('prepared history, 100 live prepends, and stale snapshot invalidation preserve data and row identity', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-history-test-'))
  try {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'verify.history-paging.ts')], {
      env: { ...process.env, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_URL: 'ws://127.0.0.1:1/ws', KOKO_TOKEN: 'fixture', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_HISTORY_PREFETCH: '1', KOKO_STARTUP_TRACE: '0' }, stdout: 'pipe', stderr: 'pipe',
    })
    const code = await child.exited, errors = await new Response(child.stderr).text()
    expect({ code, errors }).toEqual({ code: 0, errors: '' })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
