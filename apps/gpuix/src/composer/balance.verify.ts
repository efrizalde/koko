// Balancing new threads across machines (issue #268) against two real scratch daemons, in the real app. Balancing on
// with the other machine marked Prefer: the chip names it as the automatic pick, the menu says why, and a hand pick
// pins it until the send. Then the other machine is learned often-offline (its online samples are seeded the way the
// daemon records them): balancing stops picking it, its row says "often offline", and Settings shows the weights.
//
// KOKOD=<kokod binary> R3_SCRATCH=<scratch dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/composer/balance.verify.ts
// MODE=before runs the same fixture without the balancing seeds (the pre-change baseline).
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const MODE = process.env.MODE ?? 'after'
const R3 = process.env.R3_SCRATCH ?? '/tmp/koko-balance-scratch'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/koko-balance-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const KOKO = path.join(path.dirname(KOKOD), 'koko')
const ENTRY = path.resolve(import.meta.dir, '../main.tsx')
const PORT = { a: 4311, b: 4312 }
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 20000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(60) }
}

function startDaemon(name: 'a' | 'b'): ChildProcess {
  const dir = path.join(R3, name)
  mkdirSync(dir, { recursive: true }); mkdirSync(path.join(R3, `home-${name}`), { recursive: true })
  return spawn(KOKOD, ['--data-dir', dir, '--port', String(PORT[name])], { env: { HOME: path.join(R3, `home-${name}`), PATH: process.env.PATH ?? '', KOKO_HEADLESS: '1' }, stdio: ['ignore', 'ignore', openSync(path.join(R3, `${name}.log`), 'a')] })
}
async function daemonClient(name: 'a' | 'b'): Promise<KokoClient> {
  const dir = path.join(R3, name)
  await until(() => existsSync(path.join(dir, 'daemon.token')), `daemon ${name} token`, 30000)
  const client = new KokoClient({ url: `ws://127.0.0.1:${PORT[name]}/ws`, token: readFileSync(path.join(dir, 'daemon.token'), 'utf8').trim() })
  client.connect()
  await until(() => client.status === 'open', `daemon ${name} connection`, 30000)
  return client
}
const stop = async (child: ChildProcess) => { child.kill(); await new Promise<void>((resolve) => { if (child.exitCode !== null) resolve(); else child.once('exit', () => resolve()) }) }

/** The online samples daemon A keeps for itself and B, seeded as `network/online.rs` records them: A watched
 *  every slot of the last three complete days; B was online for the first ten hours of each. */
function seedOftenOffline(idA: string, idB: string) {
  const SLOT = 900, DAY = 96
  const last = Math.floor(Date.now() / 1000 / SLOT)
  const todayStart = Math.floor(last / DAY) * DAY
  const since = todayStart - 3 * DAY
  const track = (online: (slot: number) => boolean) => {
    const bytes = new Uint8Array(84)
    for (let slot = since; slot <= last; slot++) {
      if (!online(slot)) continue
      const age = last - slot
      bytes[Math.floor(age / 8)] |= 1 << (age % 8)
    }
    return { last, since, bits: [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('') }
  }
  const tracks = { [idA]: track(() => true), [idB]: track((slot) => slot % DAY < 40) }
  const value = JSON.stringify(tracks).replaceAll("'", "''")
  execFileSync('sqlite3', [path.join(R3, 'a', 'state.sqlite'), `INSERT OR REPLACE INTO meta (key, value) VALUES ('network.online.v1', '${value}');`])
}

let lastApp: Awaited<ReturnType<typeof launchFixture>> | undefined
const painted = async (app: Awaited<ReturnType<typeof launchFixture>>['app']) => { await app.clock.fastForward(16); await app.screenshot({ path: `${R3}/.flush.png` }); return String((await app.call('getPaintedText', {})).text) }

async function run(theme: 'dark' | 'light') {
  rmSync(R3, { recursive: true, force: true }); mkdirSync(R3, { recursive: true })
  const repoA = path.join(R3, 'repo-a'), repoB = path.join(R3, 'repo-b')
  execFileSync('git', ['init', '-q', repoA])
  writeFileSync(path.join(repoA, 'README.md'), '# Balance fixture\n')
  execFileSync('git', ['-C', repoA, 'add', 'README.md'])
  execFileSync('git', ['-C', repoA, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'Fixture'])
  execFileSync('git', ['clone', '-q', repoA, repoB])

  // A usable account on both machines (an API-key sign-in the daemon reads without a real credential), so
  // balancing's eligibility check has something true to work with.
  for (const name of ['a', 'b'] as const) {
    mkdirSync(path.join(R3, `home-${name}`, '.codex'), { recursive: true })
    writeFileSync(path.join(R3, `home-${name}`, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fixture' }))
  }
  const daemonA = startDaemon('a'), daemonB = startDaemon('b')
  const clientA = await daemonClient('a'), clientB = await daemonClient('b')
  const closers: (() => Promise<void> | void)[] = []
  try {
    const projectA = await clientA.call('projects.add', { path: repoA, name: 'Balance fixture' })
    await clientB.call('projects.add', { path: repoB, name: 'Balance fixture' })
    const root = execFileSync('git', ['-C', repoA, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).trim()
    for (const name of ['a', 'b'] as const) execFileSync('sqlite3', [path.join(R3, name, 'state.sqlite'), `UPDATE projects SET repo_identity = '{"repo":{"root_commit":"${root}"}}';`])
    const idA = (clientA.info as { machine_id?: string } | undefined)?.machine_id ?? clientA.info?.environment_id
    const idB = (clientB.info as { machine_id?: string } | undefined)?.machine_id ?? clientB.info?.environment_id
    assert.ok(idA && idB, 'daemons report their ids')
    for (const name of ['a', 'b'] as const) execFileSync(KOKO, ['--data-dir', path.join(R3, name), 'machines', 'enable'], { encoding: 'utf8' })
    const code = /Code: (\d{6})/.exec(execFileSync(KOKO, ['--data-dir', path.join(R3, 'b'), 'machines', 'code'], { encoding: 'utf8' }))?.[1]
    execFileSync(KOKO, ['--data-dir', path.join(R3, 'a'), 'machines', 'join', code!, `ws://127.0.0.1:${PORT.b}/ws`], { encoding: 'utf8' })
    for (const [id, name] of [[idA, 'Mac'], [idB, 'satyamas']] as const) execFileSync(KOKO, ['--data-dir', path.join(R3, 'a'), 'machines', 'rename', id!, name], { encoding: 'utf8' })
    // Balancing weighs the accounts each machine reports; wait until both report the seeded sign-in, so the
    // fixture measures placement, not account-probe timing.
    for (const c of [clientA, clientB]) {
      await until(async () => {
        const accounts = (await c.call('providers.accounts.list', {})).accounts as { provider: { kind: string }; status: string }[]
        return accounts.some((account) => account.provider.kind === 'codex' && account.status === 'signed_in')
      }, 'seeded account reported', 60000)
    }
    await Bun.sleep(1500)

    const client = path.join(R3, 'client'), creds = path.join(R3, 'credentials')
    mkdirSync(client, { recursive: true }); mkdirSync(creds, { recursive: true })
    writeFileSync(path.join(client, 'environments.json'), JSON.stringify({ selected_id: 'local', environments: [{ id: 'sat', name: 'satyamas', url: `ws://127.0.0.1:${PORT.b}/ws`, local: false }] }))
    writeFileSync(path.join(creds, `${encodeURIComponent('sat')}.token`), readFileSync(path.join(R3, 'b', 'daemon.token'), 'utf8').trim(), { mode: 0o600 })
    if (MODE === 'after') {
      // Balancing on for this client, satyamas marked Prefer.
      writeFileSync(path.join(R3, 'a', 'gpuix-ui.json'), JSON.stringify({ 'koko.machines.balance': { enabled: true, weights: { [idB]: 'prefer' } } }))
    }
    const launch = () => launchFixture(ENTRY, {
      GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_NO_ACTIVATE: '1',
      KOKO_DATA_DIR: path.join(R3, 'a'), KOKO_CLIENT_CONFIG_DIR: client, KOKO_GPUIX_CREDENTIALS_DIR: creds, KOKO_ENVIRONMENT_NAME: 'Mac',
      KOKO_URL: '', KOKO_TOKEN: '',
    })
    const open = async () => {
      const f = await launch()
      closers.push(() => f.close())
      lastApp = f
      await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
      return f
    }
    const shot = async (app: Awaited<ReturnType<typeof launchFixture>>['app'], name: string) => { await Bun.sleep(400); await app.screenshot({ path: `${OUT}/${MODE}-${name}-${theme}.png` }) }
    const reveal = async (app: Awaited<ReturnType<typeof launchFixture>>['app'], id: string) => {
      // A virtual list mounts sections as they approach; scroll until the target exists, then bring it on screen.
      let wheels = 0
      await until(async () => {
        if ((await app.getByTestId(id).count()) > 0) return true
        wheels++
        await app.mouse.wheel({ x: 900, y: 500 }, 0, wheels % 12 === 0 ? -4000 : 500)
        await Bun.sleep(300)
        return false
      }, `${id} mounts`, 90000)
      for (let i = 0; i < 14; i++) {
        const box = await app.getByTestId(id).bounds().catch(() => undefined)
        if (box && box.y > 60 && box.y + box.height < 800) return
        await app.mouse.wheel({ x: 900, y: 500 }, 0, box && box.y > 60 ? -300 : 300)
        await Bun.sleep(250)
      }
    }

    let f = await open()
    let app = f.app
    await until(async () => (await app.getByTestId('machine-picker').count()) > 0, 'machine chip appears with two machines', 40000)
    await Bun.sleep(800)
    if (MODE === 'before') {
      assert.ok((await painted(app)).includes('Mac'), 'before: the default is the machine you are at')
      await shot(app, 'chip')
      await app.getByTestId('machine-picker').click()
      await until(async () => (await app.getByTestId(`machine-${idB}`).count()) > 0, 'machine rows')
      await shot(app, 'menu')
      await app.getByTestId('machine-picker').press('escape').catch(() => {})
      await app.getByTestId('rail-settings').click()
      await app.getByTestId('settings-tab-machines').click()
      await until(async () => (await painted(app)).includes('satyamas'), 'machines settings')
      await shot(app, 'settings')
      console.log(`PASS ${theme} before: chip, menu, settings baseline`)
      return
    }

    // Balancing picks satyamas (Prefer), and the chip names it as automatic.
    await until(async () => (await painted(app)).includes('satyamas') && (await painted(app)).includes('Auto'), 'chip names the automatic pick', 90000)
    await shot(app, 'chip')
    await app.getByTestId('machine-picker').click()
    await until(async () => (await app.getByTestId('machine-auto').count()) > 0, 'auto row')
    const menu = await painted(app)
    assert.ok(menu.includes('Auto: satyamas'), 'the menu says why')
    assert.ok(menu.includes('Prefer'), 'the weight word shows')
    await shot(app, 'menu')
    // A hand pick pins Mac for this draft; the Auto row hands it back.
    await app.getByTestId(`machine-${idA}`).click()
    await until(async () => (await app.getByTestId('machine-auto').count()) === 0, 'menu closes after the pick')
    await Bun.sleep(600)
    assert.ok(!(await painted(app)).includes('Auto'), 'a manual pick drops the Auto marker')
    await app.getByTestId('machine-picker').click()
    await until(async () => (await app.getByTestId('machine-auto').count()) > 0, 'auto row again')
    await app.getByTestId('machine-auto').click()
    await Bun.sleep(600)
    await app.getByTestId('machine-picker').click()
    await until(async () => (await painted(app)).includes('Auto: satyamas'), 'auto hands the choice back', 20000)
    await shot(app, 'menu-auto-restored')
    await app.getByTestId('machine-picker').press('escape').catch(() => {})
    console.log(`PASS ${theme}: auto pick, reason, manual override, auto restore`)

    // Settings: the balancing section with weights.
    await app.getByTestId('rail-settings').click()
    await app.getByTestId('settings-tab-machines').click()
    await reveal(app, 'machines-balance')
    await shot(app, 'settings')
    await app.getByTestId('settings-back').click()
    await Bun.sleep(400)

    // satyamas is learned often-offline: balancing stops picking it despite Prefer, rows say why.
    await f.close(); closers.pop()
    seedOftenOffline(idA, idB)
    f = await open(); app = f.app
    await until(async () => (await app.getByTestId('machine-picker').count()) > 0, 'machine chip after relaunch', 40000)
    // The learning lands with the member sync after launch; reopen the menu until its rows carry it.
    await until(async () => {
      await app.getByTestId('machine-picker').click()
      await Bun.sleep(400)
      const seen = (await painted(app)).includes('often offline')
      if (!seen) { await app.getByTestId('machine-picker').press('escape').catch(() => {}); await Bun.sleep(600) }
      return seen
    }, 'the row names the learning', 60000)
    const oftenMenu = await painted(app)
    assert.ok(oftenMenu.includes('Auto: Mac'), 'balancing no longer picks the often-offline machine')
    await shot(app, 'menu-often')
    await app.getByTestId('machine-picker').press('escape').catch(() => {})
    await app.getByTestId('rail-settings').click()
    await app.getByTestId('settings-tab-machines').click()
    await app.mouse.wheel({ x: 900, y: 500 }, 0, -4000)
    await until(async () => (await painted(app)).includes('Often offline'), 'settings names the learning', 90000)
    await reveal(app, `machine-weight-${idB}`)
    await shot(app, 'settings-often')
    console.log(`PASS ${theme}: often-offline learning reaches the chip, the menu and Settings`)
    void projectA
  } catch (error) {
    console.log(`FAIL ${theme}:`, error)
    if (lastApp) { await lastApp.app.screenshot({ path: `${OUT}/failed-${theme}.png` }).catch(() => {}); console.log((await painted(lastApp.app).catch(() => '')).slice(-1200)); console.log(lastApp.diagnostics().slice(-1500)) }
    throw error
  } finally {
    for (const close of closers.reverse()) await Promise.resolve(close()).catch(() => {})
    clientA.close?.(); clientB.close?.()
    await stop(daemonA).catch(() => {}); await stop(daemonB).catch(() => {})
  }
}

for (const theme of (process.env.THEMES ?? 'dark,light').split(',') as ('dark' | 'light')[]) await run(theme)
process.exit(0)
