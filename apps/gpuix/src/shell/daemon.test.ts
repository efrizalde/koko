import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import type { DaemonInfo } from '../../../../packages/koko-client/src/types.ts'
import { bundledCommand, createLocalDaemonResolver, daemonLaunchEnv, daemonNeedsRestart, daemonPlan, daemonRpc, mayRestartDaemon, preferredDaemonPort, type DaemonDependencies } from './daemon.ts'
import { settingsRejection, setSettingsRejection } from './settingsRecovery.ts'
import { lastStartedVersion, setStartupFailure, startupFailure } from './startupRecovery.ts'

const info = { version: '0.9.1', protocol_version: 1, started_at: '2099-01-01T00:00:00Z' } as DaemonInfo
const fakeChild = () => ({ exitCode: null, signalCode: null }) as ChildProcess
async function fixture(run: (root: string, binary: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'gpuix-daemon-'))
  try { const binary = path.join(root, 'kokod'); await writeFile(binary, 'fixture'); await run(root, binary) }
  finally { await rm(root, { recursive: true, force: true }) }
}
test('the daemon restarts only for a newer bundled version, an older protocol, or a rebuild of the same version', () => {
  expect(daemonNeedsRestart(info, '0.9.1', 1)).toBe(false)
  expect(daemonNeedsRestart(info, '0.9.2')).toBe(true)
  expect(daemonNeedsRestart(info, '0.10.0')).toBe(true)
  expect(daemonNeedsRestart({ ...info, protocol_version: 0 }, '0.9.1')).toBe(true)
  expect(daemonNeedsRestart(info, '0.9.1', Date.parse(info.started_at) + 1)).toBe(true)
  // Never downgrade: a stale deb or an old AppImage next to a newer install shares the data folder.
  expect(daemonNeedsRestart(info, '0.9.0')).toBe(false)
  expect(daemonNeedsRestart({ ...info, version: '0.10.0' }, '0.9.9')).toBe(false)
  // ... even when the older binary was written after the newer daemon started.
  expect(daemonNeedsRestart({ ...info, version: '0.10.0' }, '0.9.9', Date.parse(info.started_at) + 1)).toBe(false)
})
test('daemon plan: older and newer apps, same and other protocols', () => {
  const running = { ...info, version: '0.10.0' }
  expect(daemonPlan(running, '0.10.0', 1)).toBe('keep')
  expect(daemonPlan(running, '0.10.1')).toBe('restart')
  expect(daemonPlan(running, '0.9.9')).toBe('newer-daemon')
  // Versions order as semver: a release is newer than its prereleases, and dev builds order by their number.
  expect(daemonPlan(running, '0.10.0-beta.1')).toBe('newer-daemon')
  expect(daemonPlan({ ...info, version: '0.11.0-dev.2' }, '0.11.0-dev.3')).toBe('restart')
  expect(daemonPlan({ ...info, version: '0.11.0-dev.10' }, '0.11.0-dev.9')).toBe('newer-daemon')
  expect(daemonPlan({ ...info, version: '0.11.0-dev.3' }, '0.11.0')).toBe('restart')
  // The protocol decides first: a newer daemon protocol is never restarted away; an older one is always replaced.
  expect(daemonPlan({ ...running, protocol_version: 2 }, '0.10.0')).toBe('newer-protocol')
  expect(daemonPlan({ ...running, protocol_version: 2 }, '0.11.0')).toBe('newer-protocol')
  expect(daemonPlan({ ...running, protocol_version: 0 }, '0.9.0')).toBe('restart')
  // A daemon version nothing can order is replaced only when it differs.
  expect(daemonPlan({ ...info, version: 'weird' }, '0.9.1', 1)).toBe('restart')
})
test('a running daemon that misses the quick probe is asked again, not started twice', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.token'), 'fixture')
  const timeouts: (number | undefined)[] = []
  const resolver = createLocalDaemonResolver({ root, binary, version: info.version }, {
    rpc: (async (_endpoint, _method, timeoutMs) => { timeouts.push(timeoutMs); if (timeouts.length === 1) throw Error('The daemon did not respond in time'); return info }) as typeof daemonRpc,
    launch: async () => { throw Error('must never launch') },
  })
  expect((await resolver()).url).toBe('ws://127.0.0.1:4321/ws')
  expect(timeouts).toEqual([undefined, 5000])
}))
test('an older app keeps a newer daemon running; a newer app replaces an older one', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.token'), 'fixture')
  const old = { ...info, version: '0.10.0', started_at: '2000-01-01T00:00:00Z' }
  for (const platformPolicy of [true, false]) {
    const methods: string[] = []
    // The binary was written after the running daemon started, which alone would have restarted it.
    const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.0', allowRestart: platformPolicy }, {
      rpc: (async (_endpoint, method) => { methods.push(method); return old }) as typeof daemonRpc,
      launch: async () => { throw Error('must never launch') },
    })
    expect((await resolver()).url).toBe('ws://127.0.0.1:4321/ws')
    expect(methods).toEqual(['daemon.info'])
  }
  // A daemon with a newer protocol cannot be talked to: an actionable message, no shutdown.
  const methods: string[] = []
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.0', allowRestart: true }, {
    rpc: (async (_endpoint, method) => { methods.push(method); return { ...old, protocol_version: 2 } }) as typeof daemonRpc,
    launch: async () => { throw Error('must never launch') },
  })
  await expect(resolver()).rejects.toThrow('A newer Koko is running')
  expect(methods).toEqual(['daemon.info'])
}))
test('the daemon gets none of the app’s own paths or mount variables', () => {
  const app = {
    KOKO_GPUIX_RESOURCES: '/tmp/.mount_x/usr/lib/koko-gpuix/resources', NAPI_RS_NATIVE_LIBRARY_PATH: '/tmp/.mount_x/a.node', KOKO_GPUIX_VERSION: '0.9.1',
    KOKO_GPUIX_NATIVE: 'local', KOKOD: '/h/.local/share/koko-gpuix/bin/kokod', KOKO_GPUIX_PACKAGED_DAEMON: '/h/.local/share/koko-gpuix/bin/kokod',
    APPIMAGE: '/h/Applications/K.AppImage', APPDIR: '/tmp/.mount_x', OWD: '/h', ARGV0: 'K.AppImage',
    HOME: '/h', PATH: '/usr/bin', KOKO_DATA_DIR: '/d',
  }
  // A stable CLI path (the staged copy) stays for askpass; a path inside the mount goes.
  expect(daemonLaunchEnv({ ...app, KOKO_BUNDLED_CLI: '/h/.local/share/koko-gpuix/bin/koko' })).toEqual({ HOME: '/h', PATH: '/usr/bin', KOKO_DATA_DIR: '/d', KOKO_BUNDLED_CLI: '/h/.local/share/koko-gpuix/bin/koko' })
  expect(daemonLaunchEnv({ ...app, KOKO_BUNDLED_CLI: '/tmp/.mount_x/usr/lib/koko-gpuix/koko' })).toEqual({ HOME: '/h', PATH: '/usr/bin', KOKO_DATA_DIR: '/d' })
  expect(daemonLaunchEnv({ HOME: '/h', KOKO_BUNDLED_CLI: '/Applications/K.app/Contents/MacOS/koko' })).toEqual({ HOME: '/h', KOKO_BUNDLED_CLI: '/Applications/K.app/Contents/MacOS/koko' })
  expect(app.APPDIR).toBe('/tmp/.mount_x')
})
test.skipIf(process.platform === 'win32')('an AppImage runs only commands outside its mount', () => fixture(async root => {
  const mount = path.join(root, 'mount'), app = path.join(mount, 'usr/lib/koko-gpuix'), stable = path.join(root, 'stable')
  for (const dir of [app, stable, path.join(root, 'bin')]) await mkdir(dir, { recursive: true })
  for (const dir of [app, stable, path.join(root, 'bin')]) { await writeFile(path.join(dir, 'kokod'), 'x'); await writeFile(path.join(dir, 'koko'), 'x') }
  const exe = path.join(app, 'koko-gpuix'), env = { APPIMAGE: path.join(root, 'K.AppImage'), APPDIR: mount, PATH: path.join(root, 'bin') }
  // Nothing staged: neither the mounted copy beside the executable nor whatever is on PATH is run.
  expect(bundledCommand('kokod', env, exe)).toBeUndefined()
  expect(bundledCommand('koko', env, exe)).toBeUndefined()
  expect(bundledCommand('kokod', { ...env, KOKOD: path.join(stable, 'kokod') }, exe)).toBe(path.join(stable, 'kokod'))
  // An explicit path inside the mount is refused too.
  expect(bundledCommand('kokod', { ...env, KOKOD: path.join(app, 'kokod') }, exe)).toBeUndefined()
  // Variables inherited from another AppImage do not change how a deb or rpm install finds its daemon.
  expect(bundledCommand('kokod', { ...env, APPDIR: path.join(root, 'elsewhere') }, exe)).toBe(path.join(app, 'kokod'))
}))
test('durable desktop port survives daemon discovery removal; malformed ports fail', () => fixture(async root => {
  expect(await preferredDaemonPort(root)).toBe(0)
  await writeFile(path.join(root, 'desktop.port'), '4321')
  expect(await preferredDaemonPort(root)).toBe(4321)
  await writeFile(path.join(root, 'daemon.port'), '1234')
  expect(await preferredDaemonPort(root)).toBe(1234)
  for (const value of ['0', '65536', '-1', '1e3', 'abc']) {
    await writeFile(path.join(root, 'daemon.port'), value)
    await expect(preferredDaemonPort(root)).rejects.toThrow('Invalid port')
  }
}))
test('concurrent startup returns one announcement endpoint before recovery publishes daemon.port', () => fixture(async (root, binary) => {
  let launches = 0
  await writeFile(path.join(root, 'desktop.port'), '4321')
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    rpc: (async () => { throw Error('not ready') }) as typeof daemonRpc,
    launch: async (_binary, args) => {
      launches++
      expect(args).toContain('4321')
      const id = args.at(-1)!
      await writeFile(path.join(root, 'daemon.token'), 'fixture-auth')
      await writeFile(path.join(root, `.desktop-startup-${id}.json`), JSON.stringify({ port: 4321, protocol_version: 1 }))
      return fakeChild()
    },
  })
  const endpoints = await Promise.all([resolver(), resolver(), resolver()])
  expect(launches).toBe(1)
  for (const endpoint of endpoints) expect(endpoint).toEqual({ url: 'ws://127.0.0.1:4321/ws', token: 'fixture-auth' })
  expect(await resolver()).toEqual(endpoints[0])
  expect(launches).toBe(1)
  expect(await readFile(path.join(root, 'desktop.port'), 'utf8')).toBe('4321')
}))
test('external URL never starts or shuts down a daemon, including incompatible versions', () => fixture(async root => {
  for (const remote of [info, { ...info, protocol_version: 0 }, null]) {
    const methods: string[] = []
    const resolver = createLocalDaemonResolver({ root, url: 'http://127.0.0.1:4312', token: 'fixture' }, {
      rpc: (async (_endpoint, method) => { methods.push(method); if (!remote) throw Error('offline'); return remote }) as typeof daemonRpc,
      launch: async () => { throw Error('must never launch') },
    })
    if (remote?.protocol_version === 1) expect((await resolver()).url).toBe('ws://127.0.0.1:4312/ws')
    else await expect(resolver()).rejects.toThrow(remote ? 'different version of Koko' : 'not reachable')
    expect(methods).toEqual(['daemon.info'])
  }
}))
const quiet = { running_threads: 0, queued_messages: 0, live_sessions: 1, idle_sessions: 1, terminals: 0 }
const proof = { version: '0.9.2', protocol_version: 1, verified_versions: [], min_daemon_version: '0.9.2', requires_coordinated_restart: false }
test('a desktop without a release policy cannot assume a busy daemon is compatible', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321')
  await writeFile(path.join(root, 'daemon.token'), 'fixture')
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.2', allowRestart: true }, {
    rpc: (async (_endpoint, method) => method === 'daemon.info' ? info : { ...quiet, running_threads: 1 }) as typeof daemonRpc,
  })
  await expect(resolver()).rejects.toThrow('Reconnect once running work finishes')
}))
test('a busy daemon on another protocol cannot be reused even with a matching release policy', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321')
  await writeFile(path.join(root, 'daemon.token'), 'fixture')
  const resolver = createLocalDaemonResolver({ root, binary, version: proof.version, allowRestart: true, compatibility: proof }, {
    rpc: (async (_endpoint, method) => method === 'daemon.info' ? { ...info, protocol_version: 0 } : { ...quiet, running_threads: 1 }) as typeof daemonRpc,
  })
  await expect(resolver()).rejects.toThrow('Reconnect once running work finishes')
}))
test('an older daemon without an atomic drain stays alive even after an idle snapshot', () => fixture(async (root, binary) => {
  const methods: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) { if (!server.upgrade(request)) return new Response(null, { status: 400 }) },
    websocket: {
      message(ws, message) {
        const { id, method } = JSON.parse(String(message))
        methods.push(method)
        const reply = method === 'daemon.info' ? { result: info } : method === 'daemon.activity' ? { result: quiet }
          : { error: { code: -32601, message: 'Method not found' } }
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, ...reply }))
      },
    },
  })
  try {
    await writeFile(path.join(root, 'daemon.port'), String(server.port))
    await writeFile(path.join(root, 'daemon.token'), 'fixture')
    const resolver = createLocalDaemonResolver({ root, binary, version: proof.version, allowRestart: true, compatibility: proof })
    expect((await resolver()).url).toBe(`ws://127.0.0.1:${server.port}/ws`)
    expect(methods).toEqual(['daemon.info', 'daemon.activity', 'daemon.drain'])
  } finally { await server.stop(true) }
}))
test('reopening attaches to an unlisted daemon, including a turn admitted during the probe', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321')
  await writeFile(path.join(root, 'daemon.token'), 'fixture')
  for (const activity of [{ running_threads: 1 }, { queued_messages: 1 }, { idle_sessions: 0 }, { terminals: 1 }, { sign_ins: 1 }, null, quiet]) {
    const methods: string[] = []
    const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.2', allowRestart: true, compatibility: proof }, {
      sleep: () => new Promise<void>(() => {}),
      rpc: (async (_endpoint, method) => {
        methods.push(method)
        if (method === 'daemon.info') return info
        if (method === 'daemon.activity') return activity && { ...quiet, ...activity }
        return { settled: false }
      }) as typeof daemonRpc,
    })
    expect((await resolver()).url).toBe('ws://127.0.0.1:4321/ws')
    expect(methods).toEqual(['daemon.info', 'daemon.activity', ...(activity === quiet ? ['daemon.drain'] : []), 'daemon.activity'])
  }
}))
test('a same-protocol daemon outside the probe list is replaced only after its work finishes', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321')
  await writeFile(path.join(root, 'daemon.token'), 'fixture')
  let running = true, stopped = false, clock = 0
  const finished = Promise.withResolvers<void>()
  const launched = Promise.withResolvers<void>()
  const resolver = createLocalDaemonResolver({ root, binary, version: proof.version, allowRestart: true, compatibility: proof }, {
    now: () => clock,
    sleep: async ms => { await finished.promise; clock += ms },
    rpc: (async (_endpoint, method) => {
      if (stopped) throw Error('closed')
      if (method === 'daemon.activity') return { ...quiet, running_threads: Number(running) }
      if (method === 'daemon.drain') return { settled: !running }
      if (method === 'daemon.shutdown') {
        stopped = true
        await rm(path.join(root, 'daemon.port'))
        return {}
      }
      return info
    }) as typeof daemonRpc,
    launch: async (_binary, args) => {
      await writeFile(path.join(root, `.desktop-startup-${args.at(-1)}.json`), JSON.stringify({ port: 4321, protocol_version: 1 }))
      launched.resolve()
      return fakeChild()
    },
  })
  expect((await resolver()).url).toBe('ws://127.0.0.1:4321/ws')
  expect(stopped).toBe(false)
  running = false
  finished.resolve()
  await launched.promise
  await resolver()
  expect(clock).toBeGreaterThanOrEqual(30000)
  expect(stopped).toBe(true)
}))
test('stale managed daemon must finish discovery-file cleanup before successor launch', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.listen'), 'fixture'); await writeFile(path.join(root, 'daemon.token'), 'fixture')
  let stopped = false, launched = false, slept = false
  const dependencies: Partial<DaemonDependencies> = {
    rpc: (async (_endpoint, method) => {
      if (method === 'daemon.activity') return quiet
      if (method === 'daemon.drain') return { settled: true }
      if (method === 'daemon.shutdown') { stopped = true; return {} }
      if (stopped) throw Error('closed')
      return { ...info, version: '0.0.0' }
    }) as typeof daemonRpc,
    sleep: async () => { expect(stopped).toBe(true); expect(launched).toBe(false); slept = true; await rm(path.join(root, 'daemon.port')); await rm(path.join(root, 'daemon.listen')) },
    launch: async (_binary, args) => { launched = true; expect(slept).toBe(true); await writeFile(path.join(root, `.desktop-startup-${args.at(-1)}.json`), JSON.stringify({ port: 4321, protocol_version: 1 })); return fakeChild() },
  }
  expect((await createLocalDaemonResolver({ root, binary, version: '0.9.1', allowRestart: true }, dependencies)()).url).toBe('ws://127.0.0.1:4321/ws')
  expect(stopped && launched).toBe(true)
}))
test('a development build never shuts down a daemon it did not start', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.token'), 'fixture')
  for (const existing of [{ ...info, version: '0.0.0' }, { ...info, started_at: '2000-01-01T00:00:00Z' }, { ...info, protocol_version: 0 }]) {
    const methods: string[] = []
    const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
      rpc: (async (_endpoint, method) => { methods.push(method); return existing }) as typeof daemonRpc,
      launch: async () => { throw Error('must never launch') },
    })
    if (existing.protocol_version === 1) expect((await resolver()).url).toBe('ws://127.0.0.1:4321/ws')
    else await expect(resolver()).rejects.toThrow('KOKO_ALLOW_DAEMON_RESTART=1')
    expect(methods).toEqual(['daemon.info'])
  }
}))
test('only the packaged app replacing its bundled kokod, or an explicit opt-in, may restart a daemon', () => {
  const app = '/Applications/Koko.app/Contents/MacOS/Koko'
  expect(mayRestartDaemon('/Applications/Koko.app/Contents/MacOS/kokod', {}, app, 'darwin')).toBe(true)
  expect(mayRestartDaemon('/tmp/old/kokod', {}, app, 'darwin')).toBe(false)
  expect(mayRestartDaemon('/repo/target/debug/kokod', {}, '/Users/me/.bun/bin/bun', 'darwin')).toBe(false)
  expect(mayRestartDaemon('/Users/me/.bun/bin/kokod', {}, '/Users/me/.bun/bin/bun', 'darwin')).toBe(false)
  expect(mayRestartDaemon('/repo/target/debug/kokod', { KOKO_ALLOW_DAEMON_RESTART: '1' }, '/Users/me/.bun/bin/bun', 'darwin')).toBe(true)
  expect(mayRestartDaemon('/repo/target/debug/kokod', { KOKO_ALLOW_DAEMON_RESTART: 'true' }, '/Users/me/.bun/bin/bun', 'darwin')).toBe(false)
  // A Linux AppImage runs the copy it staged outside its mount, never another binary.
  const image = '/tmp/.mount_KokoX/usr/lib/koko-gpuix/koko-gpuix'
  const copy = { KOKO_GPUIX_PACKAGED_DAEMON: '/home/me/.local/share/koko-gpuix/bin/kokod' }
  expect(mayRestartDaemon('/home/me/.local/share/koko-gpuix/bin/kokod', copy, image, 'linux')).toBe(true)
  expect(mayRestartDaemon('/tmp/.mount_KokoX/usr/lib/koko-gpuix/kokod', copy, image, 'linux')).toBe(false)
  expect(mayRestartDaemon('/home/me/.local/share/koko-gpuix/bin/kokod', copy, '/Users/me/.bun/bin/bun', 'linux')).toBe(false)
})
test('on Windows the packaged app may restart its kokod.exe, and a development run may not', () => {
  const dir = 'C:\\Users\\me\\AppData\\Local\\Programs\\Koko', app = `${dir}\\Koko.exe`
  expect(mayRestartDaemon(`${dir}\\kokod.exe`, {}, app, 'win32')).toBe(true)
  // Paths ignore case and forward slashes name the same file.
  expect(mayRestartDaemon('c:/users/ME/appdata/local/programs/koko/KOKOD.EXE', {}, app, 'win32')).toBe(true)
  // The extensionless name is not what the installer ships, and another folder's daemon is not ours.
  expect(mayRestartDaemon(`${dir}\\kokod`, {}, app, 'win32')).toBe(false)
  expect(mayRestartDaemon('C:\\old\\kokod.exe', {}, app, 'win32')).toBe(false)
  for (const runtime of ['bun.exe', 'BUN.EXE', 'node.exe', 'bun']) {
    expect(mayRestartDaemon('C:\\repo\\target\\debug\\kokod.exe', {}, `C:\\tools\\${runtime}`, 'win32')).toBe(false)
    expect(mayRestartDaemon('C:\\tools\\kokod.exe', {}, `C:\\tools\\${runtime}`, 'win32')).toBe(false)
  }
  expect(mayRestartDaemon('C:\\repo\\kokod.exe', { KOKO_ALLOW_DAEMON_RESTART: '1' }, 'C:\\tools\\bun.exe', 'win32')).toBe(true)
  // macOS and Linux stay exact: case matters and `.exe` means nothing.
  expect(mayRestartDaemon('/opt/app/KOKOD', {}, '/opt/app/Koko', 'darwin')).toBe(false)
  expect(mayRestartDaemon('/opt/app/kokod', {}, '/opt/app/bun.exe', 'linux')).toBe(true)
})
test('early daemon exit fails instead of reusing a dead startup endpoint', () => fixture(async (root, binary) => {
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    launch: async () => ({ exitCode: 1, signalCode: null }) as ChildProcess,
  })
  await expect(resolver()).rejects.toThrow('exited before announcing')
}))

test('a failed start is kept for the recovery surface with the last version that started, and a later start clears it (#343)', () => fixture(async (root, binary) => {
  setStartupFailure(null)
  await writeFile(path.join(root, 'desktop-last-started.json'), JSON.stringify({ version: '0.9.0', at: 1 }))
  const failing = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    launch: async () => ({ exitCode: 1, signalCode: null }) as ChildProcess,
  })
  await expect(failing()).rejects.toThrow('exited before announcing')
  expect(startupFailure()).toMatchObject({ version: '0.9.1', lastStarted: '0.9.0' })
  expect(startupFailure()?.error).toBeInstanceOf(Error)
  expect((startupFailure()?.error as Error).message).toContain('exited before announcing')

  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.token'), 'fixture')
  const working = createLocalDaemonResolver({ root, binary, version: info.version }, {
    rpc: (async () => info) as typeof daemonRpc,
    launch: async () => { throw Error('must never launch') },
  })
  await working()
  expect(startupFailure()).toBeNull()
  expect(lastStartedVersion(root)).toBe(info.version)
}))

test('a startup exit over a rejected settings file names the file and keeps the diagnosis for recovery', () => fixture(async (root, binary) => {
  setSettingsRejection(null)
  const diagnosis = { path: `${root}/settings.json`, status: 'rejected', kind: 'validation', field: 'network', reason: 'The setting `network` is invalid: bind address is not valid.' }
  const calls: string[][] = []
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    launch: async () => ({ exitCode: 1, signalCode: null }) as ChildProcess,
    settings: async (_binary, args) => { calls.push(args); return { code: 1, stdout: JSON.stringify(diagnosis), stderr: '' } },
  })
  await expect(resolver()).rejects.toThrow('settings file')
  await expect(resolver()).rejects.toThrow('`network` is invalid')
  expect(calls).toEqual([['--check-settings', '--json', '--data-dir', root], ['--check-settings', '--json', '--data-dir', root]])
  expect(settingsRejection()?.diagnosis.field).toBe('network')
  expect(settingsRejection()?.binary).toBe(binary)
  setSettingsRejection(null)
}))

test('separate window resolvers share the announcement while daemon recovery is pending', () => fixture(async (root, binary) => {
  let launches = 0
  const dependencies: Partial<DaemonDependencies> = {
    rpc: (async () => { throw Error('recovery pending') }) as typeof daemonRpc,
    launch: async (_binary, args) => {
      launches++
      await writeFile(path.join(root, 'daemon.token'), 'fixture')
      await writeFile(path.join(root, `.desktop-startup-${args.at(-1)}.json`), JSON.stringify({ port: 4321, protocol_version: 1 }))
      return { ...fakeChild(), pid: process.pid } as ChildProcess
    },
  }
  const a = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, dependencies)
  const b = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, dependencies)
  expect(await a()).toEqual(await b())
  expect(launches).toBe(1)
}))

test('bundledCommand prefers bin/koko.exe and never returns Windows Koko.exe itself', () => fixture(async root => {
  const gui = path.join(root, 'Koko.exe'), binDir = path.join(root, 'bin'), cli = path.join(binDir, 'koko.exe')
  await mkdir(binDir, { recursive: true })
  await writeFile(gui, 'gui')
  await writeFile(cli, 'cli')
  expect(bundledCommand('koko', { PATH: '' }, gui, 'win32')).toBe(cli)

  // Even if bin\koko.exe is removed and KOKO_BUNDLED_CLI points to sibling koko.exe, Koko.exe is never returned.
  await rm(cli, { force: true })
  const fallback = bundledCommand('koko', { PATH: '', KOKO_BUNDLED_CLI: path.join(root, 'koko.exe') }, gui, 'win32')
  expect(fallback?.toLowerCase()).not.toBe(gui.toLowerCase())
  expect(fallback?.toLowerCase()).not.toBe(path.join(root, 'koko.exe').toLowerCase())
}))

test('bundledCommand prefers bin/koko and never returns macOS Koko itself', () => fixture(async root => {
  const gui = path.join(root, 'Koko'), binDir = path.join(root, 'bin'), cli = path.join(binDir, 'koko')
  await mkdir(binDir, { recursive: true })
  await writeFile(gui, 'gui')
  await writeFile(cli, 'cli')
  expect(bundledCommand('koko', { PATH: '' }, gui, 'darwin')).toBe(cli)

  await rm(cli, { force: true })
  const fallback = bundledCommand('koko', { PATH: '', KOKO_BUNDLED_CLI: path.join(root, 'koko') }, gui, 'darwin')
  expect(fallback?.toLowerCase()).not.toBe(gui.toLowerCase())
}))

test('a running daemon bound to IPv6 loopback is reached at that address', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321')
  await writeFile(path.join(root, 'daemon.listen'), '[::1]:4321')
  await writeFile(path.join(root, 'daemon.token'), 'fixture')
  const urls: string[] = []
  const resolver = createLocalDaemonResolver({ root, binary, version: info.version }, {
    rpc: (async (endpoint) => { urls.push(endpoint.url); return info }) as typeof daemonRpc,
    launch: async () => { throw Error('must never launch') },
  })
  expect((await resolver()).url).toBe('ws://[::1]:4321/ws')
  expect(urls).toEqual(['ws://[::1]:4321/ws'])
}))

test('a cold start begins the PATH lookup at prepare and launches with that same PATH', () => fixture(async (root, binary) => {
  let lookups = 0
  const launched: string[] = []
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    platform: 'linux',
    pathLookup: async () => { lookups++; return '/login/bin:/usr/bin' },
    rpc: (async () => { throw Error('not running') }) as typeof daemonRpc,
    launch: async (_binary, args, _root, pathLookup) => {
      launched.push(await pathLookup!)
      await writeFile(path.join(root, 'daemon.token'), 'fixture')
      await writeFile(path.join(root, `.desktop-startup-${args.at(-1)}.json`), JSON.stringify({ port: 4321, protocol_version: 1 }))
      return fakeChild()
    },
  })
  expect(resolver.prepare()).toEqual({ cold: true })
  expect(lookups).toBe(1)
  expect(resolver.prepare()).toEqual({ cold: true })
  expect(lookups).toBe(1)
  expect((await resolver()).url).toBe('ws://127.0.0.1:4321/ws')
  expect(launched).toEqual(['/login/bin:/usr/bin'])
  expect(lookups).toBe(1)
}))

test('a running daemon and a second window trigger no extra PATH lookup or launch', () => fixture(async (root, binary) => {
  let lookups = 0
  const deps: Partial<DaemonDependencies> = {
    platform: 'darwin',
    pathLookup: async () => { lookups++; return '/login/bin' },
    alive: () => true,
    rpc: (async () => info) as typeof daemonRpc,
    launch: async () => { throw Error('must never launch') },
  }
  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.token'), 'fixture')
  await writeFile(path.join(root, 'daemon.pid'), '4242')
  const warm = createLocalDaemonResolver({ root, binary, version: info.version }, deps)
  expect(warm.prepare()).toEqual({ cold: false })
  expect(lookups).toBe(0)
  expect((await warm()).url).toBe('ws://127.0.0.1:4321/ws')
  expect(lookups).toBe(0)

  // A second window while the first holds the startup lock: warm, and no lookup of its own.
  await rm(path.join(root, 'daemon.pid')); await rm(path.join(root, 'daemon.port'))
  const first = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, deps)
  const second = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, deps)
  expect(first.prepare()).toEqual({ cold: true })
  expect(second.prepare()).toEqual({ cold: false })
  expect(lookups).toBe(1)
}))

test('a cold start on Windows carries the cold hint without a PATH lookup', () => fixture(async (root, binary) => {
  let lookups = 0
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    platform: 'win32',
    pathLookup: async () => { lookups++; return 'C:\\login' },
  })
  expect(resolver.prepare()).toEqual({ cold: true })
  expect(lookups).toBe(0)
}))

test('a stale daemon pid file does not hide a cold start', () => fixture(async (root, binary) => {
  await writeFile(path.join(root, 'daemon.port'), '4321'); await writeFile(path.join(root, 'daemon.pid'), '4242')
  let lookups = 0
  const resolver = createLocalDaemonResolver({ root, binary, version: '0.9.1' }, {
    platform: 'linux', alive: () => false,
    pathLookup: async () => { lookups++; return '/login/bin' },
  })
  expect(resolver.prepare()).toEqual({ cold: true })
  expect(lookups).toBe(1)
}))
