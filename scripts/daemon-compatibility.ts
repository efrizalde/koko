// Release gate. Only advertise consecutive, explicitly tested versions. A schema
// mismatch, missing evidence or failed probe requires a joint restart.
import { compatibleDaemonSchema } from './daemon-schema.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLocalDaemonResolver, daemonRpc, desktopVersion } from '../apps/gpuix/src/shell/daemon.ts'
import { compareVersions } from '../apps/gpuix/src/shell/platform.ts'
import { PROTOCOL_VERSION, type DaemonInfo, type DaemonDrainReport } from '../packages/koko-client/src/types.ts'

export async function probe(binary: string, version: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'koko-compat-'))
  const endpoint = await createLocalDaemonResolver({ root, binary, version, port: '0' })()
  try {
    const call = <T>(method: string) => daemonRpc<T>(endpoint, method, 15000)
    const info = await call<DaemonInfo>('daemon.info')
    assert.equal(info.version, version)
    assert.equal(info.protocol_version, PROTOCOL_VERSION)
    assert.ok(await call('settings.get'))
    assert.ok(Array.isArray((await call<{ projects: unknown[] }>('projects.list')).projects))
    assert.ok(Array.isArray((await call<{ threads: unknown[] }>('threads.list')).threads))
    assert.equal((await call<{ running_threads: number }>('daemon.activity')).running_threads, 0)
    assert.ok((await call<DaemonDrainReport>('daemon.drain')).settled)
    await call('daemon.drain_cancel')
  } finally {
    await daemonRpc(endpoint, 'daemon.shutdown', 5000)
  }
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
function schema(cwd: string) {
  return JSON.parse(execFileSync('cargo', ['run', '--locked', '--quiet', '--bin', 'koko-schema'], {
    cwd, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  }))
}

if (import.meta.main) {
  const version = desktopVersion()
  const current = schema(process.cwd())
  assert.equal(current.protocol_version, PROTOCOL_VERSION)
  const versions = new Map<string, string[]>()
  for (const tag of git('tag', '--list', 'release-v*', 'nightly-v*').split('\n')) {
    const previous = /^(?:release|nightly)-v(\d+\.\d+\.\d+)$/.exec(tag)?.[1]
    if (!previous || compareVersions(previous, version) >= 0) continue
    versions.set(previous, [...versions.get(previous) ?? [], tag])
  }
  const verified_versions: string[] = []
  const scratch = mkdtempSync(path.join(tmpdir(), 'koko-releases-'))
  process.env.CARGO_TARGET_DIR = path.join(scratch, 'target')
  for (const previous of [...versions.keys()].sort((a, b) => compareVersions(b, a)).slice(0, 3)) {
    const tags = versions.get(previous)!
    // daemon.info cannot distinguish two different builds of the same version.
    if (new Set(tags.map(tag => git('rev-parse', tag + '^{commit}'))).size !== 1) break
    const cwd = path.join(scratch, previous)
    try {
      git('worktree', 'add', '--detach', cwd, tags[0]!)
      if (!compatibleDaemonSchema(schema(cwd), current)) {
        console.log('Incompatible schema since', previous)
        break
      }
      execFileSync('cargo', ['build', '--locked', '--bin', 'kokod'], { cwd, stdio: 'inherit' })
      await probe(path.join(scratch, 'target/debug/kokod'), previous)
      verified_versions.push(previous)
    } catch (error) {
      console.warn('Could not verify', previous, error)
      break
    }
  }
  const proof = { version, protocol_version: PROTOCOL_VERSION, verified_versions,
    min_daemon_version: verified_versions.at(-1) ?? version, requires_coordinated_restart: verified_versions.length === 0 }
  console.log(proof)
  writeFileSync('daemon-compatibility.json', JSON.stringify(proof) + '\n')
}
