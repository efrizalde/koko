import { describe, expect, test } from 'bun:test'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fingerprintOf, readHostKeyStore, readRefusal, recordHostKey, refusedHostKey } from './hostKeys.ts'
import { sshArguments } from '../shell/platform.ts'

// Two throwaway public host keys and the fingerprints `ssh-keygen -lf` printed for them.
const OLD = 'AAAAC3NzaC1lZDI1NTE5AAAAIPDUGtG4ibQyTFHdfG8nTQzmwnntZ8aaS+ZSOtOOLdMm', OLD_FP = 'SHA256:L9FPomjzWVN0koQ1+hvhWWcUGCgHKkHOH/S0Tn54PAM'
const NEW = 'AAAAC3NzaC1lZDI1NTE5AAAAIKMA8jyTwxIGu3EqVCxBuuZZ1rFXlmfChcOSH3xYQJ/Y', NEW_FP = 'SHA256:VZ2iF6A0ZQMrTWNKVATNyHMGwYZOUW2GdFMelE9o7S4'
const OFFERED = `debug1: kex: host key algorithm: ssh-ed25519\ndebug1: Server host key: ssh-ed25519 ${NEW_FP}\n`
const scratch = async <T>(run: (dir: string) => Promise<T>) => { const dir = await mkdtemp(path.join(tmpdir(), 'koko-host-keys-')); try { return await run(dir) } finally { await rm(dir, { recursive: true, force: true }) } }

describe('SSH host keys (#214)', () => {
  test('fingerprints read the way ssh-keygen prints them', () => {
    expect(fingerprintOf(OLD)).toBe(OLD_FP)
    expect(fingerprintOf(NEW)).toBe(NEW_FP)
  })

  test('every connection checks strictly against Koko store and never accepts a new key by itself', () => {
    const args = sshArguments({ target: 'dev' })
    expect(args).toContain('StrictHostKeyChecking=yes')
    expect(args.join(' ')).not.toContain('accept-new')
    expect(args.find(arg => arg.startsWith('GlobalKnownHostsFile='))).toMatch(/^GlobalKnownHostsFile="[^"]+ssh_known_hosts"/)
    expect(args).toContain('UpdateHostKeys=no')
  })

  test('ssh refusals are recognized at its normal log level', () => {
    expect(refusedHostKey('No ED25519 host key is known for dev and you have requested strict checking.\nHost key verification failed.')).toBe(true)
    expect(refusedHostKey('dev: Permission denied (publickey).')).toBe(false)
  })

  test('a first-seen key asks with its type and fingerprint', async () => {
    const problem = await readRefusal(`${OFFERED}No ED25519 host key is known for [10.0.0.4]:2222 and you have requested strict checking.\nHost key verification failed.`, ['-p', '2222'], 'me@10.0.0.4')
    expect(problem).toMatchObject({ state: 'unknown', host: '[10.0.0.4]:2222', type: 'ssh-ed25519', fingerprint: NEW_FP, algorithm: 'ssh-ed25519', recorded: [], destination: 'me@10.0.0.4' })
    expect(problem!.options).toEqual(['-p', '2222'])
  })

  test('a changed key shows the recorded fingerprints beside the new one and says where each came from', () => scratch(async dir => {
    const yours = path.join(dir, 'known_hosts'), store = path.join(dir, 'ssh_known_hosts')
    await writeFile(yours, `# mine\ndev ssh-ed25519 ${OLD}\n`)
    await writeFile(store, `dev ssh-ed25519 ${OLD}\n`)
    const stderr = `${OFFERED}@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nOffending ED25519 key in ${yours}:2\nOffending ED25519 key in ${store}:1\nHost key for dev has changed and you have requested strict checking.\nHost key verification failed.`
    const problem = await readRefusal(stderr, [], 'dev', store)
    expect(problem).toMatchObject({ state: 'changed', host: 'dev', fingerprint: NEW_FP })
    expect(problem!.recorded).toEqual([{ type: 'ssh-ed25519', fingerprint: OLD_FP, source: 'yours' }])
  }))

  test('a revoked key is refused and offers nothing to trust, even when another entry matches', async () => {
    const problem = await readRefusal(`${OFFERED}@       WARNING: REVOKED HOST KEY DETECTED!               @\nThe ED25519 host key for dev is marked as revoked.\nOffending ED25519 key in /nowhere:1\nHost key for dev has changed`, [], 'dev')
    expect(problem).toMatchObject({ state: 'revoked', recorded: [] })
    expect(problem!.message).toContain('revoked')
  })

  test('a connection that did not refuse a host key is not a host-key question', async () => {
    expect(await readRefusal(`${OFFERED}debug1: Authentications that can continue: publickey`, [], 'dev')).toBeNull()
  })

  test('recording trust replaces only that host and key type, keeps markers and other entries, and is private', () => scratch(async dir => {
    const store = path.join(dir, 'koko', 'ssh_known_hosts')
    await mkdir(path.dirname(store))
    const salt = randomBytes(20)
    const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('[dev]:2222').digest('base64')}`
    await writeFile(store, [
      '# kept comment', `${hashed} ssh-ed25519 ${OLD}`, `[dev]:2222 ecdsa-sha2-nistp256 AAAAE2VjZHNh`, `other ssh-ed25519 ${OLD}`,
      `@revoked [dev]:2222 ssh-ed25519 ${OLD}`, `dev ssh-ed25519 ${OLD}`,
    ].join('\n') + '\n')
    await recordHostKey('[dev]:2222', 'ssh-ed25519', NEW, store)
    const lines = (await readFile(store, 'utf8')).trim().split('\n')
    expect(lines).toEqual(['# kept comment', '[dev]:2222 ecdsa-sha2-nistp256 AAAAE2VjZHNh', `other ssh-ed25519 ${OLD}`, `@revoked [dev]:2222 ssh-ed25519 ${OLD}`, `dev ssh-ed25519 ${OLD}`, `[dev]:2222 ssh-ed25519 ${NEW}`])
    if (process.platform !== 'win32') expect((await stat(store)).mode & 0o777).toBe(0o600)
  }))

  test('a missing store starts empty and is created; a store that cannot be read fails instead', () => scratch(async dir => {
    const store = path.join(dir, 'new', 'ssh_known_hosts')
    expect(await readHostKeyStore(store)).toBe('')
    await recordHostKey('dev', 'ssh-ed25519', NEW, store)
    expect(await readFile(store, 'utf8')).toBe(`dev ssh-ed25519 ${NEW}\n`)
    const broken = path.join(dir, 'broken')
    await mkdir(broken)
    await expect(readHostKeyStore(broken)).rejects.toThrow('cannot read its SSH host key list')
    await expect(recordHostKey('dev', 'ssh-ed25519', NEW, broken)).rejects.toThrow('cannot read its SSH host key list')
  }))

  test('a writer waits for another writer and both entries survive', () => scratch(async dir => {
    const store = path.join(dir, 'ssh_known_hosts')
    await Promise.all([recordHostKey('a', 'ssh-ed25519', NEW, store), recordHostKey('b', 'ssh-ed25519', OLD, store)])
    expect((await readFile(store, 'utf8')).trim().split('\n').sort()).toEqual([`a ssh-ed25519 ${NEW}`, `b ssh-ed25519 ${OLD}`])
  }))
})
