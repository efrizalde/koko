import { expect, test } from 'bun:test'
import { badgeCountValue, badgeLabel, chooseBadgeBackend, createBadgeBackend, linuxBadgeCommands, type DockTileHost } from './badge.ts'

test('each platform is served by one backend, and platforms without a badge surface get none', () => {
  expect(chooseBadgeBackend('darwin')).toBe('dock')
  expect(chooseBadgeBackend('linux')).toBe('launcher')
  // Windows has no numeric badge and the addon exposes no overlay surface: nothing, never a wrong count.
  expect(chooseBadgeBackend('win32')).toBe('none')
  expect(chooseBadgeBackend('freebsd')).toBe('none')
})

test('the label clears at zero and caps at 99+', () => {
  expect(badgeLabel(0)).toBeNull()
  expect(badgeLabel(-3)).toBeNull()
  expect(badgeLabel(Number.NaN)).toBeNull()
  expect(badgeLabel(1)).toBe('1')
  expect(badgeLabel(99)).toBe('99')
  expect(badgeLabel(100)).toBe('99+')
  expect(badgeLabel(12.9)).toBe('12')
  expect(badgeCountValue(0)).toBe(0)
  expect(badgeCountValue(150)).toBe(99)
  expect(badgeCountValue(-1)).toBe(0)
})

test('the dock backend maps counts to labels and reports an unreachable tile', () => {
  const labels: (string | null)[] = []
  let reachable = true
  const dock: DockTileHost = { setBadgeLabel: (label) => { if (!reachable) return false; labels.push(label); return true } }
  const backend = createBadgeBackend({ platform: 'darwin', dock })
  expect(backend.supported).toBe(true)
  expect(backend.set(3)).toBe(true)
  expect(backend.set(0)).toBe(true)
  expect(labels).toEqual(['3', null])
  reachable = false
  expect(backend.set(1)).toBe(false)
})

test('the Linux commands carry the count, its visibility, and the app identity', () => {
  const [gdbus, dbusSend] = linuxBadgeCommands(3, 4242)
  expect(gdbus!.command).toBe('gdbus')
  expect(gdbus!.args).toEqual([
    'emit', '--session', '--object-path', '/com/canonical/unity/launcherentry/4242',
    '--signal', 'com.canonical.Unity.LauncherEntry.Update',
    'application://dev.koko.gpuix.desktop', "{'count': <int64 3>, 'count-visible': <true>}",
  ])
  expect(dbusSend!.args).toContain('dict:string:variant:count,int64:3,count-visible,boolean:true')
  // Zero hides the count; over-cap counts clamp instead of printing a three-digit number.
  expect(linuxBadgeCommands(0, 1)[0]!.args.at(-1)).toBe("{'count': <int64 0>, 'count-visible': <false>}")
  expect(linuxBadgeCommands(150, 1)[0]!.args.at(-1)).toBe("{'count': <int64 99>, 'count-visible': <true>}")
})

test('the launcher backend tries gdbus, falls back to dbus-send, and stays silent when both fail', () => {
  const tried: string[] = []
  const backend = createBadgeBackend({
    platform: 'linux',
    pid: 7,
    run: (command) => { tried.push(command); return command === 'dbus-send' },
  })
  expect(backend.set(2)).toBe(true)
  expect(tried).toEqual(['gdbus', 'dbus-send'])
  const missing = createBadgeBackend({ platform: 'linux', run: () => false })
  expect(missing.set(2)).toBe(false)
  const throwing = createBadgeBackend({ platform: 'linux', run: () => { throw new Error('no session bus') } })
  expect(throwing.set(2)).toBe(false)
})

test('an unsupported platform reports unsupported and never applies', () => {
  const backend = createBadgeBackend({ platform: 'win32' })
  expect(backend.supported).toBe(false)
  expect(backend.set(5)).toBe(false)
})
