import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

export function metadata(out: string, addon: string, sampled = true) {
  const command = (program: string, args: string[]) => execFileSync(program, args, { encoding: 'utf8' }).trim()
  writeFileSync(path.join(out, 'metadata.json'), JSON.stringify({
    measurementRole: process.env.KOKO_MEMORY_SNAPSHOTS === '1' ? 'heap-graph diagnosis; snapshots/GC can affect later footprints; exclude resource comparisons' : process.env.KOKO_MEMORY_STACKS === '1' ? 'allocation diagnosis with stack logging; exclude timing/resource comparisons' : 'unprofiled capture',
    nativeAddonSha256: createHash('sha256').update(readFileSync(addon)).digest('hex'),
    sourceHead: command('git', ['rev-parse', 'HEAD']),
    sourceDirty: !!command('git', ['status', '--porcelain', '--untracked-files=no']),
    memoryFlags: Object.fromEntries(['KOKO_CODE_MEMORY', 'KOKO_CODE_FRAME_MEMORY', 'KOKO_CODE_SMALL_MEMORY', 'KOKO_CODE_POST_FRAME_MEMORY', 'KOKO_MEMORY_CODE_KIND', 'KOKO_MEMORY_CODE_SCROLL', 'KOKO_MEMORY_PROBE_SCROLL', 'KOKO_MEMORY_PROBE_ROUNDS', 'KOKO_MEMORY_CODE_VISUAL', 'KOKO_MEMORY_HR5_CODE', 'KOKO_EDITOR_LAYOUT_IMAGE_MEMORY', 'KOKO_IMAGE_FRAME_MOVE', 'KOKO_EDITOR_IMAGE_RELIEF', 'KOKO_LARGE_ALLOCATIONS_VM', 'KOKO_IMAGE_MEMORY', 'KOKO_EDITOR_IMAGE_MEMORY', 'KOKO_FRAME_MEMORY', 'KOKO_EDITOR_DETACH_MEMORY', 'KOKO_MEMORY_EDITOR_MANY', 'KOKO_MEMORY_EDITOR_EDITABLE', 'KOKO_MEMORY_RELIEF', 'KOKO_MEMORY_STACKS', 'MallocLargeCache', 'MIMALLOC_PURGE_DELAY', 'MIMALLOC_PURGE_DECOMMITS', 'MIMALLOC_ARENA_EAGER_COMMIT'].map(key => [key, process.env[key] ?? 'app default'])),
    hardware: command('sysctl', ['-n', 'machdep.cpu.brand_string']),
    macOS: command('sw_vers', ['-productVersion']), bun: Bun.version,
    fullRate: '1', display: 'hidden virtual test display, 1440×900 @2x, 60 Hz', warmupSeconds: sampled ? 10 : null, resourceSeconds: sampled ? 15 : null,
    createdAt: new Date().toISOString(),
  }, null, 2))
}
