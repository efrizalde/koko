import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn } from 'node:child_process'
import { parseGsettingsList, parseMonitorLine, parseTitlebarDoubleClick, readLinuxReducedMotion, readSystemVariant, watchGsettings } from './systemPrefs.ts'

const answers = (map: Record<string, string | null>) => (command: string, args: string[]) => map[[command, ...args].join(' ')] ?? null
const LIST = 'gsettings list-recursively org.gnome.desktop.interface'
const keys = (lines: Record<string, string>) => answers({ [LIST]: Object.entries(lines).map(([k, v]) => `org.gnome.desktop.interface ${k} ${v}`).join('\n') + '\n' })
const none = answers({})

test('Windows reads AppsUseLightTheme from the registry', () => {
  const dword = (value: number | null) => (subkey: string, name: string) => subkey.endsWith('Themes\\Personalize') && name === 'AppsUseLightTheme' ? value : null
  expect(readSystemVariant('win32', none, dword(0))).toBe('dark')
  expect(readSystemVariant('win32', none, dword(1))).toBe('light')
  expect(readSystemVariant('win32', none, dword(null))).toBeNull()
})

test('Linux reads color-scheme, then the GTK theme name, in one gsettings call', () => {
  expect(readSystemVariant('linux', keys({ 'color-scheme': "'prefer-dark'" }))).toBe('dark')
  expect(readSystemVariant('linux', keys({ 'color-scheme': "'prefer-light'" }))).toBe('light')
  expect(readSystemVariant('linux', keys({ 'color-scheme': "'default'", 'gtk-theme': "'Yaru-dark'" }))).toBe('dark')
  expect(readSystemVariant('linux', keys({ 'color-scheme': "'default'", 'gtk-theme': "'Adwaita'" }))).toBe('light')
  expect(readSystemVariant('linux', none)).toBeNull()
  expect(readSystemVariant('darwin', keys({ 'color-scheme': "'prefer-dark'" }))).toBeNull()
})

test('gsettings list-recursively lines are read by key, for that schema only', () => {
  const out = "org.gnome.desktop.interface color-scheme 'prefer-dark'\norg.gnome.desktop.interface font-name 'Cantarell 11'\norg.gnome.other color-scheme 'x'\n"
  const map = parseGsettingsList(out, 'org.gnome.desktop.interface')
  expect(map.get('color-scheme')).toBe("'prefer-dark'")
  expect(map.get('font-name')).toBe("'Cantarell 11'")
  expect(map.size).toBe(2)
  expect(parseGsettingsList(null, 'org.gnome.desktop.interface').size).toBe(0)
})

test('GNOME enable-animations false is reduced motion', () => {
  expect(readLinuxReducedMotion(keys({ 'enable-animations': 'false' }))).toBe(true)
  expect(readLinuxReducedMotion(keys({ 'enable-animations': 'true' }))).toBe(false)
  expect(readLinuxReducedMotion(none)).toBeNull()
})

test('GNOME title-bar double click maps to the addon actions', () => {
  expect(parseTitlebarDoubleClick("'toggle-maximize'\n")).toBe('maximize')
  expect(parseTitlebarDoubleClick("'minimize'")).toBe('minimize')
  expect(parseTitlebarDoubleClick("'menu'")).toBe('menu')
  expect(parseTitlebarDoubleClick("'lower'")).toBe('none')
  expect(parseTitlebarDoubleClick("'none'")).toBe('none')
  expect(parseTitlebarDoubleClick(null)).toBe('maximize')
})

test('gsettings monitor lines give the key and value', () => {
  expect(parseMonitorLine('enable-animations: false')).toEqual({ key: 'enable-animations', value: 'false' })
  expect(parseMonitorLine("action-double-click-titlebar: 'minimize'")).toEqual({ key: 'action-double-click-titlebar', value: "'minimize'" })
  expect(parseMonitorLine('')).toBeNull()
  expect(parseMonitorLine('enable-animations:')).toBeNull()
})

// A stand-in monitor child: the test drives its error, close, and output by hand.
class FakeChild extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => this.stdout, unref: () => {} })
  exitCode: number | null = null
  killed = false
  kills = 0
  kill() { this.killed = true; this.kills++; return true }
  unref() {}
}

const fakeSpawn = () => {
  const calls: { command: string; args: string[]; child: FakeChild }[] = []
  const spawnChild = ((command: string, args: string[]) => {
    const child = new FakeChild()
    calls.push({ command, args, child })
    return child as unknown as ChildProcess
  }) as typeof spawn
  return { calls, spawnChild }
}

test('Linux monitor runs under a parent-death signal, plain spawn is the startup fallback', () => {
  const { calls, spawnChild } = fakeSpawn()
  const seen: string[] = []
  const stop = watchGsettings('org.example.wrapped', ['enable-animations'], (key, value) => seen.push(`${key}=${value}`), spawnChild, 'linux')
  expect(calls.map(c => [c.command, ...c.args])).toEqual([['setpriv', '--pdeathsig', 'SIGTERM', '--', 'gsettings', 'monitor', 'org.example.wrapped']])
  // The helper is missing: error, then close. Only one plain fallback spawns.
  calls[0]!.child.emit('error', new Error('spawn setpriv ENOENT'))
  calls[0]!.child.emit('close', -2)
  expect(calls.map(c => [c.command, ...c.args])).toEqual([
    ['setpriv', '--pdeathsig', 'SIGTERM', '--', 'gsettings', 'monitor', 'org.example.wrapped'],
    ['gsettings', 'monitor', 'org.example.wrapped'],
  ])
  calls[1]!.child.stdout.emit('data', 'enable-animations: false\n')
  expect(seen).toEqual(['enable-animations=false'])
  stop()
  expect(calls[1]!.child.kills).toBe(1)
  stop()
  expect(calls[1]!.child.kills).toBe(1)
})

test('a wrapped monitor that dies at startup falls back, unless its last listener already left', () => {
  const first = fakeSpawn()
  const stopFirst = watchGsettings('org.example.rejected', ['enable-animations'], () => {}, first.spawnChild, 'linux')
  first.calls[0]!.child.emit('close', 1)
  expect(first.calls.map(c => c.command)).toEqual(['setpriv', 'gsettings'])
  stopFirst()
  expect(first.calls[1]!.child.kills).toBe(1)

  const second = fakeSpawn()
  const stopSecond = watchGsettings('org.example.abandoned', ['enable-animations'], () => {}, second.spawnChild, 'linux')
  stopSecond()
  expect(second.calls[0]!.child.kills).toBe(1)
  second.calls[0]!.child.emit('error', new Error('spawn setpriv ENOENT'))
  second.calls[0]!.child.emit('close', -2)
  expect(second.calls).toHaveLength(1)
})

test('off Linux, and with no gsettings, the plain spawn just never calls back', () => {
  const { calls, spawnChild } = fakeSpawn()
  let callsBack = 0
  const stop = watchGsettings('org.example.plain', ['enable-animations'], () => { callsBack++ }, spawnChild, 'darwin')
  expect(calls.map(c => [c.command, ...c.args])).toEqual([['gsettings', 'monitor', 'org.example.plain']])
  calls[0]!.child.emit('error', new Error('spawn gsettings ENOENT'))
  calls[0]!.child.emit('close', -2)
  expect(calls).toHaveLength(1)
  expect(callsBack).toBe(0)
  stop()
})
