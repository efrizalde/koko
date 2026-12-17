import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ICON_POSES, iconMotionTransform, type IconMotion } from './iconMotion.ts'

test('every action pose is distinct and transform-only', () => {
  const names = Object.keys(ICON_POSES) as IconMotion[]
  expect(names.length).toBeGreaterThan(100)
  const poses = names.map(n => JSON.stringify(ICON_POSES[n], Object.keys(ICON_POSES[n]).sort()))
  expect(new Set(poses).size).toBe(names.length)
  for (const pose of Object.values(ICON_POSES)) {
    for (const key of Object.keys(pose)) expect(['rotate', 'scale', 'translateX', 'translateY']).toContain(key)
  }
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

// The sidebar/nav/composer/transcript sweep: every icon-bearing control in
// the area carries a motion, and every catalog pose is wired to an action.
test('sidebar, nav, composer and transcript controls all carry a wired motion', () => {
  const src = join(import.meta.dir, '..')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.tsx') && !/\.(test|verify|fixture)\./.test(entry.name)) files.push(path)
    }
  }
  for (const area of ['sidebar', 'nav', 'composer', 'transcript']) walk(join(src, area))
  for (const file of ['Sidebar.tsx', 'Composer.tsx', 'Transcript.tsx']) files.push(join(src, file))
  const text = files.map(f => readFileSync(f, 'utf8')).join('\n')

  for (const name of Object.keys(ICON_POSES)) {
    expect(text.includes(`'${name}'`) || text.includes(`"${name}"`), `pose ${name} is wired`).toBe(true)
  }
  // Icon-bearing JSX controls without a motion prop (brand/provider marks in
  // iconNode are the one deliberate exception: they are identities, not glyphs).
  const missing: string[] = []
  for (const file of files) {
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
