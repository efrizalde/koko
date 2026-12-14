import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eraseFolder, MARKER_TTL_MS, resetFolders, safeToErase, takeResetMarker, writeResetMarker } from './factoryReset.ts'
import { relaunchCommand } from './factoryResetRun.ts'
import { resetWordMatches } from '../settings/FactoryReset.tsx'

const windows = { platform: 'win32' as const, home: 'C:\\Users\\ada', env: { USERPROFILE: 'C:\\Users\\ada', APPDATA: 'C:\\Users\\ada\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' } }
const mac = { platform: 'darwin' as const, home: '/Users/ada', env: { HOME: '/Users/ada' } }

test('a reset erases the daemon folder and every folder the app keeps, each once', () => {
  expect(resetFolders(windows)).toEqual([
    'C:\\Users\\ada\\.koko',
    'C:\\Users\\ada\\AppData\\Roaming\\koko-gpuix',
    // Per-machine files and caches share %LOCALAPPDATA%\koko-gpuix.
    'C:\\Users\\ada\\AppData\\Local\\koko-gpuix',
    'C:\\Users\\ada\\AppData\\Roaming\\dev.koko.desktop',
  ])
  expect(resetFolders(mac)).toEqual([
    '/Users/ada/.koko',
    '/Users/ada/Library/Application Support/koko-gpuix',
    '/Users/ada/Library/Caches/koko-gpuix',
    '/Users/ada/Library/Application Support/dev.koko.desktop',
  ])
  // A scratch run touches only its own folders.
  expect(resetFolders({ ...mac, env: { ...mac.env, KOKO_DATA_DIR: '/tmp/s/data', KOKO_CLIENT_CONFIG_DIR: '/tmp/s/client', KOKO_GPUIX_CREDENTIALS_DIR: '/tmp/s/creds' } }))
    .toEqual(['/tmp/s/data', '/tmp/s/client', '/tmp/s/creds'])
})

test('a misset folder is never erased: home, a root, the app, or anything holding them', () => {
  const app = '/Applications/Koko.app/Contents/MacOS/Koko'
  expect(safeToErase('/Users/ada/.koko', mac, app)).toBe(true)
  expect(safeToErase('/Users/ada', mac, app)).toBe(false)
  expect(safeToErase('/Users/ada/', mac, app)).toBe(false)
  expect(safeToErase('/Users', mac, app)).toBe(false)
  expect(safeToErase('/', mac, app)).toBe(false)
  expect(safeToErase('relative/.koko', mac, app)).toBe(false)
  expect(safeToErase('/Applications/Koko.app', mac, app)).toBe(false)
  expect(safeToErase('C:\\Users\\ADA', windows, 'C:\\x\\Koko.exe')).toBe(false)
  expect(safeToErase('C:\\', windows, 'C:\\x\\Koko.exe')).toBe(false)
  expect(safeToErase('C:\\Users\\ada\\AppData\\Local\\Programs\\Koko', windows, 'C:\\Users\\ada\\AppData\\Local\\Programs\\Koko\\Koko.exe')).toBe(false)
  expect(safeToErase('C:\\Users\\ada\\AppData\\Local\\koko-gpuix', windows, 'C:\\Users\\ada\\AppData\\Local\\Programs\\Koko\\Koko.exe')).toBe(true)
})

test('a reset request is used once, only fresh, and only from the temp folder', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-reset-test-'))
  try {
    const now = 1_000_000
    const file = writeResetMarker(4242, now, dir)
    expect(takeResetMarker(file, now + 1000, dir)).toEqual({ parent: 4242, at: now })
    expect(existsSync(file)).toBe(false)
    expect(takeResetMarker(file, now + 1000, dir)).toBeNull()
    const stale = writeResetMarker(4242, now, dir)
    expect(takeResetMarker(stale, now + MARKER_TTL_MS + 1, dir)).toBeNull()
    expect(existsSync(stale)).toBe(false)
    // Any other file, even with the right contents, is not a request.
    const other = path.join(dir, 'state.json')
    writeFileSync(other, JSON.stringify({ parent: 1, at: now }))
    expect(takeResetMarker(other, now, dir)).toBeNull()
    expect(existsSync(other)).toBe(true)
    expect(takeResetMarker(undefined, now, dir)).toBeNull()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('erasing retries while a file is still held, then reports what stayed', () => {
  let calls = 0
  expect(eraseFolder('/x', () => { if (++calls < 3) throw Error('EBUSY') }, () => {})).toBeNull()
  expect(calls).toBe(3)
  expect(eraseFolder('/x', () => { throw Error('EBUSY: resource busy') }, () => {}, 4)).toBe('EBUSY: resource busy')
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-reset-test-'))
  mkdirSync(path.join(dir, 'worktrees', 'a'), { recursive: true })
  writeFileSync(path.join(dir, 'state.sqlite'), 'x')
  expect(eraseFolder(dir)).toBeNull()
  expect(existsSync(dir)).toBe(false)
})

test('the app starts again the way it was started', () => {
  expect(relaunchCommand({}, 'C:\\Users\\ada\\AppData\\Local\\Programs\\Koko\\Koko.exe', ['bun', 'B:/~BUN/root/entry.js'], [], 'win32'))
    .toEqual({ command: 'C:\\Users\\ada\\AppData\\Local\\Programs\\Koko\\Koko.exe', args: [], appImage: false })
  expect(relaunchCommand({}, '/Applications/Koko.app/Contents/MacOS/Koko', ['bun', '/$bunfs/root/entry'], [], 'darwin'))
    .toEqual({ command: '/Applications/Koko.app/Contents/MacOS/Koko', args: [], appImage: false })
  expect(relaunchCommand({}, 'C:\\tools\\bun.exe', ['C:\\tools\\bun.exe', 'C:\\src\\main.tsx'], ['--hot'], 'win32'))
    .toEqual({ command: 'C:\\tools\\bun.exe', args: ['--hot', 'C:\\src\\main.tsx'], appImage: false })
  expect(relaunchCommand({ APPIMAGE: '/home/ada/Koko.AppImage', APPDIR: '/tmp/.mount_Koko' }, '/tmp/.mount_Koko/koko-gpuix', ['x'], [], 'linux'))
    .toEqual({ command: '/home/ada/Koko.AppImage', args: [], appImage: true })
})

test('the typed word opens the button only when it is "reset"', () => {
  expect(resetWordMatches('reset')).toBe(true)
  expect(resetWordMatches('  Reset ')).toBe(true)
  expect(resetWordMatches('rese')).toBe(false)
  expect(resetWordMatches('reset koko')).toBe(false)
  expect(resetWordMatches('')).toBe(false)
})
