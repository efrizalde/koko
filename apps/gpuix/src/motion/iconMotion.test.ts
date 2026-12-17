import { expect, test } from 'bun:test'
import { ICON_POSES, iconMotionTransform, type IconMotion } from './iconMotion.ts'

test('every action pose is distinct and transform-only', () => {
  const names = Object.keys(ICON_POSES) as IconMotion[]
  expect(names.length).toBeGreaterThan(100)
  const poses = names.map(n => JSON.stringify(ICON_POSES[n]))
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
