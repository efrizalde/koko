import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'koko-memory-log-'))
process.env.KOKO_CLIENT_CONFIG_DIR = dir
process.env.KOKO_MEMORY_LOG_MS = '3600000'
const { addMemoryContext, memoryStep, privateMemory, sampleMemory, startMemoryLog } = await import('./memoryLog.ts')

test('a line carries the footprint, the JS heap, each context and the steps since the last line', () => {
  startMemoryLog()
  addMemoryContext('panes', () => [{ thread: 't1', blocks: 3 }])
  memoryStep('thread-open', { id: 't1' })
  sampleMemory('test')
  const lines = readFileSync(path.join(dir, 'memory.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(lines[0].reason).toBe('launch')
  const line = lines.at(-1)
  // Two apps share the file, so every line names its writer.
  expect(lines[0].pid).toBe(process.pid)
  expect(line.pid).toBe(process.pid)
  // The physical footprint comes from macOS (`rusage_info_v0`); elsewhere the line carries null.
  if (process.platform === 'darwin') expect(line.footprintMb).toBeGreaterThan(1)
  else {
    expect(line.footprintMb).toBeNull()
    expect(line.peakMb).toBe(0)
  }
  if (process.platform === 'win32') {
    expect(line.privateCommitMb).toBeGreaterThan(1)
    // Older Windows can provide commit alone.
    if (line.privateWorkingSetMb !== null) expect(line.privateWorkingSetMb).toBeGreaterThan(1)
  } else {
    expect(line.privateCommitMb).toBeNull()
    expect(line.privateWorkingSetMb).toBeNull()
  }
  expect(line.js.heapMb).toBeGreaterThan(0)
  expect(line.panes).toEqual([{ thread: 't1', blocks: 3 }])
  expect(line.steps.map((s: { phase: string }) => s.phase)).toEqual(['thread-open'])
  // Steps go out once.
  sampleMemory('test')
  expect(JSON.parse(readFileSync(path.join(dir, 'memory.jsonl'), 'utf8').trim().split('\n').at(-1)!).steps).toBeUndefined()
})

test('Windows reports private bytes without reusing missing counters from a previous sample', () => {
  const fill = (words: BigUint64Array) => { words[9] = 2048n }
  expect(privateMemory((words, size) => { fill(words); words[10] = 1024n; return size === 96 })).toEqual({ commit: 2048, workingSet: 1024 })
  // Accepts the size but leaves the newer field alone, or refuses the size.
  expect(privateMemory(words => { fill(words); return true })).toEqual({ commit: 2048, workingSet: null })
  expect(privateMemory((words, size) => { fill(words); return size === 80 })).toEqual({ commit: 2048, workingSet: null })
  expect(privateMemory(() => false)).toEqual({ commit: null, workingSet: null })
  expect(privateMemory(null)).toEqual({ commit: null, workingSet: null })
})
