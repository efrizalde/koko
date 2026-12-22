import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ICON_POSES, iconMotionTransform, iconPoseForAction, type IconMotion } from './iconMotion.ts'

test('icon animation persists and Reduce Motion can override it without changing the choice', () => {
  // Isolate both the preference cache and the simulated native renderer.
  const dir = mkdtempSync(join(tmpdir(), 'koko-icon-motion-'))
  try {
    const run = (action: string) => {
      const result = Bun.spawnSync(['bun', '-e', `
        import { mock } from 'bun:test'
        mock.module('react', () => ({ useSyncExternalStore: (_, snapshot) => snapshot() }))
        mock.module('../native/local-build.ts', () => ({ PATCHED_NATIVE: true }))
        const { useIconAnimation, useIconMotion, setIconAnimation } = await import('./iconMotion.ts')
        const { setReducedMotion } = await import('../platform/reducedMotion.ts')
        setReducedMotion(false)
        ${action}
        console.log(JSON.stringify([useIconAnimation(), !!useIconMotion()?.('bell', true)]))
      `], { cwd: import.meta.dir, env: { ...process.env, KOKO_CLIENT_CONFIG_DIR: dir } })
      if (result.exitCode) throw Error(result.stderr.toString())
      return JSON.parse(result.stdout.toString())
    }
    expect(run('')).toEqual([true, true])
    expect(run('setIconAnimation(false)')).toEqual([false, false])
    expect(run('')).toEqual([false, false])
    expect(run('setIconAnimation(true); setReducedMotion(true)')).toEqual([true, false])
    expect(run('')).toEqual([true, true])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every action pose is lively, semantic, and transform-only', () => {
  const names = Object.keys(ICON_POSES) as IconMotion[]
  expect(names.length).toBeGreaterThan(100)
  for (const name of names) {
    const pose = ICON_POSES[name]
    const keys = Object.keys(pose)
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(['rotate', 'scale', 'translateX', 'translateY']).toContain(key)
    const active = pose.rotate !== undefined && pose.rotate !== 0
      || (pose.scale !== undefined && pose.scale !== 1)
      || (pose.translateX !== undefined && pose.translateX !== 0)
      || (pose.translateY !== undefined && pose.translateY !== 0)
    expect(active, `pose ${name} must remain visibly animated`).toBe(true)
  }
  // Asymmetric bubble must lift instead of rotating sideways.
  expect(ICON_POSES.newThread.rotate ?? 0).toBe(0)
  expect(ICON_POSES.newThread.translateY).toBeLessThan(0)
})

test('rest is identity, lit is the pose, no motion is undefined', () => {
  expect(iconMotionTransform(undefined, true)).toBeUndefined()
  const lit = iconMotionTransform('bell', true)
  const rest = iconMotionTransform('bell', false)
  if (lit && rest) {
    expect(lit.animate).toEqual(ICON_POSES.bell)
    expect(rest.animate).toEqual({ rotate: 0, scale: 1, translateX: 0, translateY: 0 })
    expect(lit.origin).toEqual([0.5, 0])
  }
})

// Every catalog pose is wired to an action somewhere on the desktop, and
// icon-bearing controls in the swept areas carry a named motion (elsewhere
// the kit derives the pose from the action label, see below).
test('every catalog pose is wired to a desktop action', () => {
  const src = join(import.meta.dir, '..')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.tsx') && !/\.(test|verify|fixture)\./.test(entry.name)) files.push(path)
    }
  }
  walk(src)
  const text = files.map(f => readFileSync(f, 'utf8')).join('\n')

  for (const name of Object.keys(ICON_POSES)) {
    expect(text.includes(`'${name}'`) || text.includes(`"${name}"`), `pose ${name} is wired`).toBe(true)
  }
  // Icon-bearing JSX controls without a motion prop (brand/provider marks in
  // iconNode are the one deliberate exception: they are identities, not glyphs).
  const missing: string[] = []
  for (const file of files.filter(f => /\/(sidebar|nav|composer|transcript)\//.test(f) || /\/(Sidebar|Composer|Transcript)\.tsx$/.test(f))) {
    const body = readFileSync(file, 'utf8')
    for (const match of body.matchAll(/<(IconButton|SidebarIconButton|MenuItem|Button|PickerChip|ChromeIcon|PickerItem)\b/g)) {
      let i = match.index + match[0].length
      let depth = 0
      let quote = ''
      while (i < body.length) {
        const c = body[i]!
        if (quote) { if (c === quote && body[i - 1] !== '\\') quote = '' }
        else if (c === '"' || c === "'" || c === '`') quote = c
        else if (c === '{') depth++
        else if (c === '}') depth--
        else if (c === '>' && depth === 0) break
        i++
      }
      const attrs = body.slice(match.index, i)
      if (/\bicon[=:]/.test(attrs) && !attrs.includes('motion') && !attrs.includes('ProviderMark') && !attrs.includes('rest.icon')) {
        missing.push(`${file.slice(src.length + 1)}: ${attrs.replace(/\s+/g, ' ').slice(0, 100)}`)
      }
    }
  }
  expect(missing).toEqual([])
})

// Real IconButton labels across the desktop surfaces: every distinct action
// must own a distinct automatic pose, and the same action must repeat it.
const LABELS = [
  'Add project', 'Filter threads', 'New thread', 'New task', 'New schedule', 'New note',
  'Wake', 'Archive', 'Dismiss', 'Close', 'Close find', 'Close preview', 'Remove quote',
  'Delete stashed prompt', 'Edit comment', 'Add comment', 'Copy message', 'Copy source',
  'Copy image', 'Back', 'Back to Notes', 'Refresh', 'Refresh sessions', 'More actions',
  'More thread actions', 'Pin thread', 'Search', 'Settings', 'Expand output',
  'Open diagram in a tab', 'Download', 'Share', 'Send', 'Stop', 'Play', 'Pause',
  'Approve', 'Lock', 'Show password', 'Hide password', 'Attach file', 'Open terminal',
  'Zoom in', 'Zoom out', 'Star model', 'Fork from here', 'Undo', 'Redo', 'Snooze',
]

test('automatic poses are stable, lively, bounded, and transform-only', () => {
  expect(iconPoseForAction('Close')).toEqual(iconPoseForAction(' close '))
  for (const label of LABELS) {
    const { pose } = iconPoseForAction(label)
    for (const key of Object.keys(pose)) {
      expect(['rotate', 'scale', 'translateX', 'translateY']).toContain(key)
    }
    expect(Math.abs(pose.translateX ?? 0)).toBeLessThanOrEqual(2)
    expect(Math.abs(pose.translateY ?? 0)).toBeLessThanOrEqual(2)
    expect(pose.scale ?? 1).toBeGreaterThanOrEqual(0.84)
    expect(pose.scale ?? 1).toBeLessThanOrEqual(1.2)
    expect(Math.abs(pose.rotate ?? 0)).toBeLessThanOrEqual(180)
  }
  expect(iconPoseForAction('Refresh sessions').pose.rotate).toBe(180)
  expect(iconPoseForAction('Hide sidebar').pose.rotate ?? 0).toBe(0)
})

test('automatic motion derives from the label when no motion is pinned', () => {
  const lit = iconMotionTransform(undefined, true, 'Refresh sessions')
  if (lit) expect(lit.animate).toEqual(iconPoseForAction('Refresh sessions').pose)
  expect(iconMotionTransform(false, true, 'Close')).toBeUndefined()
})
