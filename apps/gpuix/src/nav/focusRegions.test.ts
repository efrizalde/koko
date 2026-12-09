import { describe, expect, test } from 'bun:test'
import { cycleFocusRegion, getActiveRegion, nextRegionId, noteRegionFocus, registerFocusRegion, type FocusRegionId } from './focusRegions.ts'
import { setNav } from './store.ts'

const HOME: FocusRegionId[] = ['sidebar', 'conversation', 'composer', 'dock']

describe('nextRegionId', () => {
  test('walks the order and wraps at both ends', () => {
    const all = new Set(HOME)
    expect(nextRegionId(HOME, all, 'sidebar', 1)).toBe('conversation')
    expect(nextRegionId(HOME, all, 'dock', 1)).toBe('sidebar')
    expect(nextRegionId(HOME, all, 'sidebar', -1)).toBe('dock')
    expect(nextRegionId(HOME, all, 'composer', -1)).toBe('conversation')
  })

  test('skips hidden areas', () => {
    const noDock = new Set<FocusRegionId>(['sidebar', 'conversation', 'composer'])
    expect(nextRegionId(HOME, noDock, 'composer', 1)).toBe('sidebar')
    const onlyComposer = new Set<FocusRegionId>(['composer'])
    expect(nextRegionId(HOME, onlyComposer, 'composer', 1)).toBe('composer')
    expect(nextRegionId(HOME, new Set(), 'composer', 1)).toBeNull()
  })

  test('starts at an end when nothing holds focus yet', () => {
    const all = new Set(HOME)
    expect(nextRegionId(HOME, all, null, 1)).toBe('sidebar')
    expect(nextRegionId(HOME, all, null, -1)).toBe('dock')
    expect(nextRegionId(HOME, all, 'settings-content', 1)).toBe('sidebar')
  })
})

describe('cycleFocusRegion', () => {
  test('moves to the next visible area and remembers it', () => {
    setNav({ settingsOpen: false })
    const focused: string[] = []
    const off = [
      registerFocusRegion('sidebar', { focus: () => (focused.push('sidebar'), true), visible: () => true }),
      registerFocusRegion('composer', { focus: () => (focused.push('composer'), true), visible: () => true }),
      registerFocusRegion('dock', { focus: () => (focused.push('dock'), true), visible: () => false }),
    ]
    try {
      noteRegionFocus('sidebar')
      expect(cycleFocusRegion(1)).toBe(true)
      expect(focused).toEqual(['composer'])
      expect(getActiveRegion()).toBe('composer')
      // The dock is hidden: forward wraps to the sidebar, backward returns to the composer.
      expect(cycleFocusRegion(1)).toBe(true)
      expect(getActiveRegion()).toBe('sidebar')
      expect(cycleFocusRegion(-1)).toBe(true)
      expect(getActiveRegion()).toBe('composer')
    } finally {
      for (const unregister of off) unregister()
    }
  })

  test('an area that cannot take focus passes the key to the next', () => {
    setNav({ settingsOpen: false })
    const off = [
      registerFocusRegion('conversation', { focus: () => false, visible: () => true }),
      registerFocusRegion('composer', { focus: () => true, visible: () => true }),
    ]
    try {
      noteRegionFocus('sidebar')
      expect(cycleFocusRegion(1)).toBe(true)
      expect(getActiveRegion()).toBe('composer')
    } finally {
      for (const unregister of off) unregister()
    }
  })

  test('in Settings only the settings areas cycle', () => {
    setNav({ settingsOpen: true })
    const off = [
      registerFocusRegion('sidebar', { focus: () => true, visible: () => true }),
      registerFocusRegion('settings-sections', { focus: () => true, visible: () => true }),
      registerFocusRegion('settings-content', { focus: () => true, visible: () => true }),
    ]
    try {
      noteRegionFocus('settings-sections')
      expect(cycleFocusRegion(1)).toBe(true)
      expect(getActiveRegion()).toBe('settings-content')
      expect(cycleFocusRegion(1)).toBe(true)
      expect(getActiveRegion()).toBe('settings-sections')
    } finally {
      for (const unregister of off) unregister()
      setNav({ settingsOpen: false })
    }
  })
})
