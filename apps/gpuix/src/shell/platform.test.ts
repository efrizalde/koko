import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bootstrapPlan, checkRelease, cliStatus, compareVersions, endpointCandidates, installCli, networkBootstrapPlan, parseListenAddress, parseSshTarget, shellQuote, sshConfigHosts, tunnelPlan, uninstallCli } from './platform.ts'

test('SSH plans preserve desktop target validation and loopback-only forwarding', () => {
  expect(parseSshTarget('ssh://deploy@10.0.0.4:2222')).toEqual({ target: 'deploy@10.0.0.4', port: 2222 })
  for (const input of ['-oProxyCommand=evil', 'user@-host', 'host name', 'host:0', 'host:65536', 'a@b@c']) expect(() => parseSshTarget(input)).toThrow()
  expect(sshConfigHosts('Host work *.example !other\nHost work staging # comment\n')).toEqual(['work', 'staging'])
  expect(sshConfigHosts('host=lower\nHost "two words" plain\n  Host  =  spaced\n')).toEqual(['lower', 'plain', 'spaced'])
  const config = { target: 'deploy@host', port: 2222, localPort: 50001, remotePort: 4173, dataDir: "/tmp/a'$(touch nope)" }
  const plan = bootstrapPlan(config)
  expect(plan.installIfMissingOrOlder.stdin).toContain('KOKO_REPO must name the Koko release repository')
  expect(plan.installIfMissingOrOlder.stdin).not.toContain('github.com/efrizalde/koko')
  expect(bootstrapPlan({ ...config, dataDir: undefined }).probe.stdin).toContain('$HOME/.koko')
  expect(plan.probe.args).toContain('BatchMode=yes')
  expect(plan.probe.stdin).toContain(`KOKO_DATA_DIR=${shellQuote(config.dataDir)}`)
  expect(plan.tunnel.args).toContain('127.0.0.1:50001:127.0.0.1:4173')
  expect(plan.tunnel.args).toContain('ExitOnForwardFailure=yes')
  expect(plan.startIfUnreachable.stdin).toContain('--bind 127.0.0.1 --port 4173')
  expect(plan.startIfUnreachable.stdin).toContain('systemctl --user enable --now kokod')
  expect(() => bootstrapPlan(config, 'http://insecure.test/install')).toThrow()
})

test('CLI install/uninstall is idempotent and preserves unrelated executables and links', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gpuix-scratch-cli-'))
  const bundled = path.join(root, 'bundle', 'koko'), target = path.join(root, 'bin', 'koko')
  try {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(path.dirname(bundled)); await writeFile(bundled, 'fixture binary')
    expect((await installCli({ bundled, target })).installed).toBe(true)
    expect((await installCli({ bundled, target })).installed).toBe(true)
    await uninstallCli({ bundled, target }); await uninstallCli({ bundled, target })
    await writeFile(target, 'unrelated command')
    await expect(installCli({ bundled, target })).rejects.toThrow('different command')
    await expect(uninstallCli({ bundled, target })).rejects.toThrow('not a link')
    expect(await readFile(target, 'utf8')).toBe('unrelated command')
    await rm(target); await symlink(path.join(root, 'missing'), target)
    expect((await cliStatus({ bundled, target })).occupied).toBe(true)
    await expect(installCli({ bundled, target })).rejects.toThrow()
    await expect(uninstallCli({ bundled, target })).rejects.toThrow('another installation')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('release checks are read-only and reject incomplete or failed manifests', async () => {
  const fetcher = (async () => new Response(JSON.stringify({ version: '0.5.0', notes: 'Release notes' })))
  expect(await checkRelease('0.4.9', fetcher)).toEqual({ version: '0.5.0', notes: 'Release notes', newer: true, installable: false })
  expect(compareVersions('v1.10.0', '1.9.9')).toBeGreaterThan(0)
  expect(compareVersions('1.0.0-preview', '1.0.0')).toBeLessThan(0)
  await expect(checkRelease('0.4.9', (async () => new Response('{}')))).rejects.toThrow('incomplete')
  await expect(checkRelease('0.4.9', (async () => new Response('', { status: 503 })))).rejects.toThrow('503')
})

test('orders dev builds between releases', () => {
  expect(compareVersions('0.21.0-dev.1', '0.20.9')).toBeGreaterThan(0)
  expect(compareVersions('0.21.0', '0.21.0-dev.9')).toBeGreaterThan(0)
  expect(compareVersions('0.21.0-dev.10', '0.21.0-dev.9')).toBeGreaterThan(0)
  expect(compareVersions('0.21.0-dev.9', '0.21.0-dev.10')).toBeLessThan(0)
  expect(compareVersions('v0.21.0-dev.3', '0.21.0-dev.3')).toBe(0)
  expect(compareVersions('0.20.9', '0.21.0-dev.1')).toBeLessThan(0)
  expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0)
  expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0)
  expect(compareVersions('1.0.0+build.5', '1.0.0')).toBe(0)
  expect(() => compareVersions('1.0', '1.0.0')).toThrow('invalid')
})

test('SSH installer plans forward a validated release repository', () => {
  const saved = process.env.KOKO_REPO
  const config = { target: 'host', localPort: 50001, remotePort: 4173 }
  try {
    process.env.KOKO_REPO = 'owner/koko'
    for (const version of ['1.2.3', '1.2.4-dev.10']) {
      for (const plan of [bootstrapPlan(config, undefined, version), networkBootstrapPlan(config, version)]) {
        expect(plan.installIfMissingOrOlder.stdin).toContain("KOKO_REPO='owner/koko'; export KOKO_REPO")
        expect(plan.installIfMissingOrOlder.stdin).toContain(`set -- --version 'v${version}'`)
      }
    }
    for (const version of ['1.2.3-rc.1', 'latest']) {
      expect(() => bootstrapPlan(config, undefined, version)).toThrow('published Koko version')
      expect(() => networkBootstrapPlan(config, version)).toThrow('published Koko version')
    }
    for (const tag of ['staging-v1.2.3', 'nightly-v1.2.4', 'release-v1.2.3-dev.1']) {
      expect(() => networkBootstrapPlan(config, '1.2.3', tag)).toThrow('matching release tag')
    }
    const nightly = '1.2.4-nightly.20261221.1'
    expect(networkBootstrapPlan(config, nightly, `nightly-v${nightly}`).installIfMissingOrOlder.stdin)
      .toContain(`set -- --version 'nightly-v${nightly}'`)
    expect(() => networkBootstrapPlan(config, nightly, `release-v${nightly}`)).toThrow('matching release tag')
    expect(() => networkBootstrapPlan(config, nightly)).toThrow('matching release tag')
    expect(() => bootstrapPlan(config, 'https://example.com/install')).toThrow('not supported')
    process.env.KOKO_REPO = 'owner/koko;touch bad'
    expect(() => bootstrapPlan(config)).toThrow('KOKO_REPO')
  } finally {
    if (saved === undefined) delete process.env.KOKO_REPO
    else process.env.KOKO_REPO = saved
  }
})

test('SSH targets and tunnels accept bracketed IPv6 and the address the daemon bound', () => {
  expect(parseSshTarget('deploy@[2001:db8::1]:2222')).toEqual({ target: 'deploy@[2001:db8::1]', port: 2222 })
  expect(parseSshTarget('ssh://[::1]')).toEqual({ target: '[::1]' })
  for (const input of ['deploy@[not-an-ip]', 'deploy@[::1', 'deploy@::1', '[::1]:70000']) expect(() => parseSshTarget(input)).toThrow()
  // ssh itself takes the literal without brackets; the forward destination keeps them.
  const plan = tunnelPlan({ target: 'deploy@[2001:db8::1]', port: 2222, localPort: 50001, remotePort: 4173, remoteHost: '::1' })
  expect(plan.args).toContain('127.0.0.1:50001:[::1]:4173')
  expect(plan.args.at(-1)).toBe('deploy@2001:db8::1')
  expect(tunnelPlan({ target: 'host', localPort: 50001, remotePort: 4173, remoteHost: '192.168.1.2' }).args).toContain('127.0.0.1:50001:192.168.1.2:4173')
  expect(() => tunnelPlan({ target: 'host', localPort: 50001, remotePort: 4173, remoteHost: 'evil.example' })).toThrow('not an IP')
  expect(bootstrapPlan({ target: 'host', localPort: 50001, remotePort: 4173 }).probe.stdin).toContain('daemon.listen')
})

test('probe candidates follow the recorded bind, then both loopbacks', () => {
  expect(parseListenAddress('[::1]:4173')).toEqual({ host: '::1', port: 4173, family: 6 })
  expect(parseListenAddress('daemon.example:4173')).toBeUndefined()
  expect(endpointCandidates('127.0.0.1:4173', 4173).map(c => c.host)).toEqual(['127.0.0.1'])
  expect(endpointCandidates('[::1]:4173', 4173).map(c => c.host)).toEqual(['::1'])
  expect(endpointCandidates('192.168.1.2:4173', 4173).map(c => c.host)).toEqual(['192.168.1.2'])
  expect(endpointCandidates('[2001:db8::2]:4173', 4173).map(c => c.host)).toEqual(['2001:db8::2'])
  expect(endpointCandidates('0.0.0.0:4173', 4173).map(c => c.host)).toEqual(['127.0.0.1'])
  expect(endpointCandidates('[::]:4173', 4173).map(c => c.host)).toEqual(['::1', '127.0.0.1'])
  expect(endpointCandidates(undefined, 4199)).toEqual([{ host: '127.0.0.1', port: 4199, family: 4 }, { host: '::1', port: 4199, family: 6 }])
  expect(endpointCandidates('garbage', 4199).map(c => c.host)).toEqual(['127.0.0.1', '::1'])
})
