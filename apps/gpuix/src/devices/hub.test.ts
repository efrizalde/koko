import { expect, test } from 'bun:test'
import { deviceHub, inputPacket, jpegReader } from './hub.ts'

test('remote hubs require TLS and credentials; loopback tunnels and plugin prefixes work', () => {
  expect(deviceHub('http://127.0.0.1:3400/', '').base).toBe('http://127.0.0.1:3400')
  expect(deviceHub('https://mac.example/hub/', 'session').base).toBe('https://mac.example/hub')
  expect(() => deviceHub('http://mac.example', 'session')).toThrow('HTTPS')
  expect(() => deviceHub('https://mac.example', '')).toThrow('session token')
  expect(() => deviceHub('https://mac.example/?token=secret', 'session')).toThrow('separately')
  expect(() => deviceHub('http://localhost@mac.example', 'session')).toThrow()
})

test('video frames split anywhere and multiple frames in one read preserve JPEG boundaries', () => {
  const stream = Buffer.from('abcdffd80001ffd9abcdffd802ffd9', 'hex')
  for (let n = 1; n <= stream.length; n++) {
    const frames: string[] = []
    const ingest = jpegReader(frame => frames.push(frame.toString('hex')))
    for (let i = 0; i < stream.length; i += n) ingest(stream.subarray(i, i + n))
    expect(frames).toEqual(['ffd80001ffd9', 'ffd802ffd9'])
  }
})

test('touch release and app switching use each platform’s wire format', () => {
  const end = { type: 'end', x: 0.2, y: 0.9 } as const
  expect(JSON.parse(String(inputPacket('android', end)))).toEqual({ type: 'touch', action: 'up', x: 0.2, y: 0.9 })
  const ios = Buffer.from(inputPacket('ios', end))
  expect(ios[0]).toBe(3)
  expect(JSON.parse(ios.toString('utf8', 1))).toEqual(end)
  expect(String(inputPacket('ios', 'recents'))).toBe('\x04{"button":"app_switcher"}')
})
