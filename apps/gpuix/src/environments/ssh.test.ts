import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bootstrapSsh, listSshHosts, readSshConfigHosts, parseProbe, runSsh, type BootstrapDependencies, type BootstrapProgress } from './ssh.ts'
import { readPackagedReleaseTag, writePackagedReleaseTag } from '../../packaging/release-tag.ts'
import type { CommandPlan } from '../shell/platform.ts'
const machine = 'os=Linux\narch=aarch64\nkokod=/fixture/kokod\nversion=0.9.1\ncurl=1\nport=4173\ntoken=fixture-bootstrap\n'
function fixture() {
  const plans: CommandPlan[] = [], paired: unknown[] = [], stopped: string[] = [], progress: BootstrapProgress[] = []
  const deps: BootstrapDependencies = {
    version: '0.9.1', run: async plan => { plans.push(plan); return machine },
    tunnel: async () => 12345, stop: id => { stopped.push(id) },
    info: async () => ({ version: '0.9.1', hostname: 'scratch', environment_id: 'fixture-environment' }),
    shutdown: async () => {}, sleep: async () => {},
    pair: async (...args) => { paired.push(args); return { machineId: 'fixture-id', name: 'Fixture' } },
  }
  return { deps, plans, paired, stopped, progress, report: (value: BootstrapProgress) => progress.push(value) }
}
describe('SSH setup process boundary', () => {
  test('reuses a healthy daemon and pairs only with verified identity through loopback', async () => {
    const f = fixture()
    await bootstrapSsh({ id: 'fixture-id', name: 'Fixture', target: 'deploy@fixture:2222', data_dir: "/scratch/with ' quote" }, f.report, f.deps)
    expect(f.plans).toHaveLength(1)
    expect(f.plans[0]!.args).toContain('2222')
    expect(f.plans[0]!.args).not.toContain('fixture-bootstrap')
    expect(f.plans[0]!.stdin).toContain(String.raw`'/scratch/with '\'' quote'`)
    expect(f.paired[0]).toEqual([12345, 'fixture-bootstrap', expect.objectContaining({id:'fixture-id'}), expect.objectContaining({target:'deploy@fixture',port:2222,local_port:12345}), 'fixture-environment'])
    expect(f.progress.map(p => `${p.step}:${p.state}`)).toEqual(['connect:running','connect:done','install:done','start:running','start:done','pair:running','pair:done'])
  })
  test('installs a missing daemon and waits for a reachable daemon before pairing', async () => {
    const f = fixture(); let probes = 0, checks = 0
    f.deps.info = async () => { if (++checks <= 2) throw Error('not started'); return {version:'0.9.1',hostname:'scratch',environment_id:'fixture-environment'} } // both loopback families miss before the start
    f.deps.run = async plan => { f.plans.push(plan); if (plan.stdin?.includes('printf')) return ++probes === 1 ? 'os=Linux\narch=aarch64\ncurl=1\n' : machine; return '' }
    await bootstrapSsh({ name:'Fixture', target:'fixture' }, f.report, f.deps)
    expect(f.plans.some(p => p.stdin?.includes("curl --proto '=https'"))).toBe(true)
    expect(f.plans.some(p => p.stdin?.includes('nohup kokod'))).toBe(true)
    expect(f.paired).toHaveLength(1)
  })
  test('stops owned tunnel and reports the failed step without saving on an install failure', async () => {
    const f = fixture(); f.deps.run = async () => 'os=Linux\narch=aarch64\n'
    await expect(bootstrapSsh({ id:'fixture-id', name:'Fixture', target:'fixture' }, f.report, f.deps)).rejects.toThrow('curl')
    expect(f.paired).toHaveLength(0); expect(f.stopped).toEqual(['fixture-id'])
    expect(f.progress.at(-1)).toEqual(expect.objectContaining({step:'install',state:'failed'}))
  })
  test('rejects SSH argument injection before starting a process', async () => {
    const f = fixture()
    for (const target of ['-oProxyCommand=bad', 'host;touch bad', 'user@host$(whoami)', 'host:70000']) await expect(bootstrapSsh({ name:'Fixture',target }, f.report, f.deps)).rejects.toThrow()
    expect(f.plans).toHaveLength(0)
  })
  test('reads literal aliases from an isolated config', async () => {
    const dir = await mkdtemp(path.join(tmpdir(),'gpuix-ssh-'))
    try { const file = path.join(dir,'config'); await writeFile(file,'Host work staging *.private !excluded\n'); expect(await listSshHosts(file)).toEqual(['work','staging']) } finally { await rm(dir,{recursive:true,force:true}) }
  })
  // The mock ssh is a `#!/bin/sh` script and the check reads its pid with `kill(pid, 0)`: neither exists on Windows.
  test.skipIf(process.platform === 'win32')('cancellation kills only the task-owned mock process', async () => {
    const dir = await mkdtemp(path.join(tmpdir(),'gpuix-ssh-'))
    const previous = process.env.KOKO_SSH
    try {
      const script = path.join(dir,'mock-ssh'), pidFile = path.join(dir,'pid')
      await writeFile(script, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 30\n`, { mode: 0o700 })
      process.env.KOKO_SSH = script
      const controller = new AbortController()
      const result = runSsh({ command:'ssh',args:[],timeoutMs:5000 },controller.signal)
      for (let i=0;i<100;i++) { try { await readFile(pidFile); break } catch { await Bun.sleep(10) } }
      const pid = Number(await readFile(pidFile,'utf8'))
      controller.abort(); await expect(result).rejects.toThrow('canceled')
      for (let i=0;i<100;i++) { try { process.kill(pid,0); await Bun.sleep(10) } catch { break } }
      expect(() => process.kill(pid,0)).toThrow()
    } finally { if (previous === undefined) delete process.env.KOKO_SSH; else process.env.KOKO_SSH=previous; await rm(dir,{recursive:true,force:true}) }
  })
})


describe('trusted network SSH setup', () => {
  test('automatic probing never installs or updates a missing daemon', async () => {
    const f = fixture(); f.deps.run = async plan => { f.plans.push(plan); return 'os=Linux\narch=aarch64\ncurl=1\n' }
    await expect(bootstrapSsh({ name: 'Fixture', target: 'fixture', network_setup: 'connect' }, f.report, f.deps)).rejects.toThrow('Install and connect')
    expect(f.plans).toHaveLength(1)
    expect(f.plans[0]!.args).toContain('StrictHostKeyChecking=yes')
    expect(f.paired).toHaveLength(0)
  })
  test('an old installed daemon is connected without a silent upgrade', async () => {
    const f = fixture(); f.deps.version = '9.0.0'
    await bootstrapSsh({ name: 'Fixture', target: 'fixture', network_setup: 'connect' }, f.report, f.deps)
    expect(f.plans).toHaveLength(1)
    expect(f.paired).toHaveLength(1)
  })
  test('Install and connect pins the release, verifies signatures, starts a service before pairing', async () => {
    const f = fixture(); let probes = 0
    f.deps.run = async plan => {
      f.plans.push(plan)
      if (plan.stdin?.includes("printf 'os=")) return ++probes === 1 ? 'os=Linux\narch=aarch64\ncurl=1\n' : machine
      return ''
    }
    await bootstrapSsh({ name: 'Fixture', target: 'fixture', network_setup: 'install' }, f.report, f.deps)
    const installation = f.plans.find(plan => plan.stdin?.includes("set -- --version 'v0.9.1'"))!
    expect(installation.stdin).toContain('$BASE/$ARCHIVE.koko.sig')
    expect(installation.stdin).toContain('openssl dgst -sha256 -verify')
    expect(f.plans.some(plan => plan.stdin?.includes('set -- --service-only --port 4173'))).toBe(true)
    expect(f.plans.some(plan => plan.stdin?.includes('nohup kokod'))).toBe(false)
    expect(f.paired).toHaveLength(1)
  })
  test('a package installs its own exact release on SSH, even when stable and nightly have the same version', async () => {
    const resources = await mkdtemp(path.join(tmpdir(), 'koko-package-tag-'))
    try {
      expect(readPackagedReleaseTag(resources)).toBeUndefined()
      for (const tag of ['nightly-v0.9.1', 'release-v0.9.1']) {
        writePackagedReleaseTag(resources, '0.9.1', tag)
        const f = fixture(); let probes = 0
        f.deps.releaseTag = readPackagedReleaseTag(resources)
        f.deps.run = async plan => {
          f.plans.push(plan)
          if (plan.stdin?.includes("printf 'os=")) return ++probes === 1 ? 'os=Linux\narch=aarch64\ncurl=1\n' : machine
          return ''
        }
        await bootstrapSsh({ name: 'Fixture', target: 'fixture', network_setup: 'install' }, f.report, f.deps)
        const installation = f.plans.find(plan => plan.stdin?.includes('openssl dgst -sha256 -verify'))!
        expect(installation.stdin).toContain("set -- --version '" + tag + "'")
        expect(f.paired).toHaveLength(1)
      }
      expect(() => writePackagedReleaseTag(resources, '0.9.1', 'nightly-v2.0.0')).toThrow('does not match')
      writePackagedReleaseTag(resources, '0.9.2-nightly.20261221.1', 'nightly-v0.9.2-nightly.20261221.1')
      expect(readPackagedReleaseTag(resources)).toBe('nightly-v0.9.2-nightly.20261221.1')
      expect(() => writePackagedReleaseTag(resources, '0.9.2-nightly.20261221.1', 'release-v0.9.2-nightly.20261221.1')).toThrow('does not match')
    } finally { await rm(resources, { recursive: true, force: true }) }
  })
  test('Windows provides a precise setup blocker without executing the Unix installer', async () => {
    const f = fixture(); f.deps.run = async plan => { f.plans.push(plan); return 'os=Windows_NT\narch=AMD64\n' }
    await expect(bootstrapSsh({ name: 'Fixture', target: 'fixture', network_setup: 'install' }, f.report, f.deps)).rejects.toThrow('verifying its detached signature')
    expect(f.plans).toHaveLength(1); expect(f.paired).toHaveLength(0)
  })
  test('a pre-aborted SSH process does not wait or throw a timer initialization error', async () => {
    const abort = new AbortController(); abort.abort()
    await expect(runSsh({ command: 'ssh', args: [], timeoutMs: 100 }, abort.signal)).rejects.toThrow('canceled')
  })
})

describe('SSH adoption by bound address', () => {
  test('a daemon bound only to IPv6 loopback is adopted through that address', async () => {
    const f = fixture(), hosts: (string | null | undefined)[] = []
    f.deps.run = async plan => { f.plans.push(plan); return machine.replace('port=4173', 'port=4173\nlisten=[::1]:4173') }
    f.deps.tunnel = async (_id, ssh) => { hosts.push(ssh.remote_host); return 12345 }
    await bootstrapSsh({ id: 'fixture-id', name: 'Fixture', target: 'deploy@[2001:db8::1]:2222' }, f.report, f.deps)
    expect(hosts).toEqual(['::1', '::1'])
    expect(f.paired[0]).toEqual([12345, 'fixture-bootstrap', expect.anything(), expect.objectContaining({ target: 'deploy@[2001:db8::1]', remote_host: '::1', remote_port: 4173 }), 'fixture-environment'])
  })
  test('a daemon bound to one specific address is probed at that address', async () => {
    const f = fixture(), hosts: (string | null | undefined)[] = []
    f.deps.run = async plan => { f.plans.push(plan); return machine.replace('port=4173', 'port=4173\nlisten=192.168.1.2:4173') }
    f.deps.tunnel = async (_id, ssh) => { hosts.push(ssh.remote_host); return 12345 }
    await bootstrapSsh({ name: 'Fixture', target: 'fixture' }, f.report, f.deps)
    expect(hosts).toEqual(['192.168.1.2', '192.168.1.2'])
    expect(f.paired).toHaveLength(1)
  })
  test('without a recorded listen address both loopbacks are probed in order', async () => {
    const f = fixture(), hosts: (string | null | undefined)[] = []
    let checks = 0
    f.deps.tunnel = async (_id, ssh) => { hosts.push(ssh.remote_host); return 12345 }
    f.deps.info = async () => { if (++checks === 1) throw Error('refused'); return { version: '0.9.1', hostname: 'scratch', environment_id: 'fixture-environment' } }
    await bootstrapSsh({ name: 'Fixture', target: 'fixture' }, f.report, f.deps)
    expect(hosts).toEqual(['127.0.0.1', '::1', '::1'])
    expect(f.paired[0]).toEqual([12345, 'fixture-bootstrap', expect.anything(), expect.objectContaining({ remote_host: '::1' }), 'fixture-environment'])
  })
  test('a daemon that never answers names the families tried', async () => {
    const f = fixture()
    f.deps.info = async () => { throw Error('refused') }
    await expect(bootstrapSsh({ name: 'Fixture', target: 'fixture' }, f.report, f.deps)).rejects.toThrow('tried IPv4 127.0.0.1:4173, IPv6 [::1]:4173')
    expect(f.paired).toHaveLength(0)
  })
})

describe('SSH config import (#214)', () => {
  test('includes are followed with quoted paths, several per line, globs, ~ and relative paths, and unreadable files are named', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'koko-ssh-config-'))
    try {
      const ssh = path.join(home, '.ssh'), app = path.join(home, 'Library', 'Application Support', 'tool')
      await mkdir(path.join(ssh, 'config.d'), { recursive: true }); await mkdir(app, { recursive: true })
      await writeFile(path.join(ssh, 'config'), [
        'Host main',
        `Include "~/Library/Application Support/tool/ssh_config" config.d/* missing.conf`,
        'include=nested', 'Host = "quoted" *.wild !neg # comment',
      ].join('\n'))
      await writeFile(path.join(app, 'ssh_config'), 'Host from-space\n')
      await writeFile(path.join(ssh, 'config.d', 'b'), 'HOST from-glob-b\n')
      await writeFile(path.join(ssh, 'config.d', 'a'), 'Host from-glob-a other\n')
      await writeFile(path.join(ssh, 'nested'), 'Host nested\nInclude config\n')
      const found = await readSshConfigHosts(path.join(ssh, 'config'), home)
      expect(found.hosts.sort()).toEqual(['from-glob-a', 'from-glob-b', 'from-space', 'main', 'nested', 'other', 'quoted'])
      expect(found.skipped).toEqual([path.join(ssh, 'missing.conf')])
    } finally { await rm(home, { recursive: true, force: true }) }
  })
  test('a missing top-level config is simply empty', async () => {
    expect(await readSshConfigHosts('/nonexistent/koko/config', '/nonexistent')).toEqual({ hosts: [], skipped: [] })
  })
})
