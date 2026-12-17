// Windows `TMP`/`TEMP` startup handling against simulated environments: nothing here reads or
// writes this machine's variables, and the writability probe is injected except where the real
// one is the subject.
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { preserveCustomTemp, probeWritableDir } from './tempEnv.ts'

const writable = () => true
const unwritable = () => false

test('only a custom TEMP set: the environment is left untouched, TMP is never synthesized', () => {
  for (const env of [{ TEMP: 'D:\\Scratch' }, { TEMP: 'D:\\Scratch', TMP: '' }]) {
    const before = { ...env }
    expect(preserveCustomTemp(env, 'win32', writable)).toBe(false)
    expect(env).toEqual(before)
  }
})

test('blank TMP with a writable custom TEMP: both variables name the same directory', () => {
  const env: Record<string, string | undefined> = { TMP: '  ', TEMP: 'D:\\Scratch' }
  const probed: string[] = []
  expect(preserveCustomTemp(env, 'win32', dir => { probed.push(dir); return true })).toBe(true)
  expect(env).toEqual({ TMP: 'D:\\Scratch', TEMP: 'D:\\Scratch' })
  expect(probed).toEqual(['D:\\Scratch'])
})

test('blank TMP keeps its own spelling when the environment spells it differently', () => {
  const env: Record<string, string | undefined> = { Tmp: '\t', Temp: 'D:\\Scratch' }
  expect(preserveCustomTemp(env, 'win32', writable)).toBe(true)
  expect(env).toEqual({ Tmp: 'D:\\Scratch', Temp: 'D:\\Scratch' })
})

test('unwritable, relative, blank, or missing TEMP leaves a blank TMP exactly as found', () => {
  const cases: Array<[Record<string, string | undefined>, (dir: string) => boolean]> = [
    [{ TMP: ' ', TEMP: 'D:\\Scratch' }, unwritable],
    [{ TMP: ' ', TEMP: 'scratch\\temp' }, writable],
    [{ TMP: ' ', TEMP: 'C:scratch' }, writable],
    [{ TMP: ' ', TEMP: '   ' }, writable],
    [{ TMP: ' ' }, writable],
  ]
  for (const [env, probe] of cases) {
    const before = { ...env }
    expect(preserveCustomTemp(env, 'win32', probe)).toBe(false)
    expect(env).toEqual(before)
  }
})

test('an explicitly set TMP is never corrected, system folder included, and never probed', () => {
  for (const tmp of ['C:\\Windows\\Temp', 'D:\\Mine', ' D:\\Mine ']) {
    const env = { TMP: tmp, TEMP: 'D:\\Scratch' }
    expect(preserveCustomTemp(env, 'win32', () => { throw Error('must not probe') })).toBe(false)
    expect(env.TMP).toBe(tmp)
  }
})

test('other platforms never touch the environment', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const env = { TMP: ' ', TEMP: '/scratch' }
    expect(preserveCustomTemp(env, platform, writable)).toBe(false)
    expect(env).toEqual({ TMP: ' ', TEMP: '/scratch' })
  }
})

test('the real probe accepts a writable folder, cleans up after itself, and refuses the rest', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-temp-env-'))
  try {
    expect(probeWritableDir(dir)).toBe(true)
    expect(readdirSync(dir)).toEqual([])
    const file = path.join(dir, 'a-file')
    writeFileSync(file, '')
    expect(probeWritableDir(file)).toBe(false)
    expect(probeWritableDir(path.join(dir, 'missing'))).toBe(false)
    expect(existsSync(file)).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
