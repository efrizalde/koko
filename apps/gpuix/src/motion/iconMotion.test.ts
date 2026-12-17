import { expect, test } from 'bun:test'
import { ICON_POSES, iconMotionTransform, iconPoseForAction, type IconMotion } from './iconMotion.ts'

test('ten named motions, every pose distinct and transform-only', () => {
  const names = Object.keys(ICON_POSES) as IconMotion[]
  expect(names).toHaveLength(10)
  const poses = names.map(n => JSON.stringify(ICON_POSES[n]))
  expect(new Set(poses).size).toBe(10)
  for (const pose of Object.values(ICON_POSES)) {
    for (const key of Object.keys(pose)) expect(['rotate', 'scale', 'translateX', 'translateY']).toContain(key)
  }
})

test('rest is identity, lit is the pose, opt-out is undefined', () => {
  expect(iconMotionTransform(false, true, 'Close')).toBeUndefined()
  const lit = iconMotionTransform('bell', true)
  const rest = iconMotionTransform('bell', false)
  if (lit && rest) {
    expect(lit.animate).toEqual(ICON_POSES.bell)
    expect(rest.animate).toEqual({ rotate: 0, scale: 1, translateX: 0, translateY: 0 })
    expect(lit.origin).toEqual([0.5, 0])
  }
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

test('automatic poses are distinct per action, stable per label, transform-only', () => {
  const poses = LABELS.map(l => JSON.stringify(iconPoseForAction(l).pose))
  expect(new Set(poses).size).toBe(LABELS.length)
  expect(iconPoseForAction('Close')).toEqual(iconPoseForAction(' close '))
  for (const label of LABELS) {
    const { pose } = iconPoseForAction(label)
    for (const key of Object.keys(pose)) {
      expect(['rotate', 'scale', 'translateX', 'translateY']).toContain(key)
    }
    expect(Math.abs(pose.translateX ?? 0)).toBeLessThanOrEqual(1.8)
    expect(Math.abs(pose.translateY ?? 0)).toBeLessThanOrEqual(1.8)
    expect(pose.scale ?? 1).toBeGreaterThanOrEqual(0.84)
    expect(pose.scale ?? 1).toBeLessThanOrEqual(1.2)
  }
})

test('automatic motion derives from the label when no motion is pinned', () => {
  const lit = iconMotionTransform(undefined, true, 'Refresh sessions')
  if (lit) expect(lit.animate).toEqual(iconPoseForAction('Refresh sessions').pose)
})
