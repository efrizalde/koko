import { afterEach, expect, test } from 'bun:test'
import { setKeyPlatform } from '../platform/keys.ts'
import { screenKey } from './keys.ts'

let restore = () => {}
afterEach(() => restore())
const on = (platform: NodeJS.Platform) => { restore = setKeyPlatform(platform) }

test('letters are typed as they come out, with whatever keyboard this computer has', () => {
  on('linux')
  expect(screenKey({ key: 'a', keyChar: 'a' }, 'windows')).toEqual({ type: 'text', text: 'a' })
  expect(screenKey({ key: 'a', keyChar: 'A', modifiers: { shift: true } as never }, 'windows')).toEqual({ type: 'text', text: 'A' })
  expect(screenKey({ key: 'space', keyChar: ' ' }, 'windows')).toEqual({ type: 'text', text: ' ' })
  expect(screenKey({ key: '1', keyChar: '!', modifiers: { shift: true } as never }, 'linux')).toEqual({ type: 'text', text: '!' })
})

test('keys with a name and shortcuts are pressed', () => {
  on('linux')
  expect(screenKey({ key: 'enter' }, 'linux')).toEqual({ type: 'key', key: 'enter' })
  expect(screenKey({ key: 'tab', modifiers: { shift: true } as never }, 'linux')).toEqual({ type: 'key', key: 'tab', modifiers: ['shift'] })
  expect(screenKey({ key: 'c', modifiers: { ctrl: true } as never }, 'windows')).toEqual({ type: 'key', key: 'c', modifiers: ['ctrl'] })
  expect(screenKey({ key: 'f4', modifiers: { alt: true } as never }, 'windows')).toEqual({ type: 'key', key: 'f4', modifiers: ['alt'] })
})

test('Command and Control stand for each other between a Mac and other computers', () => {
  on('darwin')
  expect(screenKey({ key: 'c', modifiers: { cmd: true } as never }, 'windows')).toEqual({ type: 'key', key: 'c', modifiers: ['ctrl'] })
  expect(screenKey({ key: 'c', modifiers: { cmd: true } as never }, 'macos')).toEqual({ type: 'key', key: 'c', modifiers: ['meta'] })
  restore()
  on('win32')
  expect(screenKey({ key: 'c', modifiers: { ctrl: true } as never }, 'macos')).toEqual({ type: 'key', key: 'c', modifiers: ['meta'] })
})

test('characters written with Option or AltGr arrive as those characters', () => {
  on('darwin')
  expect(screenKey({ key: 's', keyChar: 'ß', modifiers: { alt: true } as never }, 'windows')).toEqual({ type: 'text', text: 'ß' })
  restore()
  on('win32')
  expect(screenKey({ key: 'q', keyChar: '@', modifiers: { ctrl: true, alt: true } as never }, 'macos')).toEqual({ type: 'text', text: '@' })
})

test('F6 gives the keyboard back, and keys that mean nothing there are left out', () => {
  on('linux')
  expect(screenKey({ key: 'f6' }, 'linux')).toBe('leave')
  expect(screenKey({ key: 'f6', modifiers: { shift: true } as never }, 'linux')).toBe('leave')
  expect(screenKey({ key: 'shift' }, 'linux')).toBeNull()
  expect(screenKey({ key: 'audiovolumeup' }, 'linux')).toBeNull()
  expect(screenKey({ key: '' }, 'linux')).toBeNull()
})
