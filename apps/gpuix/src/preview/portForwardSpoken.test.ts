import { describe, expect, test } from 'bun:test'
import {
  claimPortForwardSpoken,
  finishPortForwardSpoken,
  offerPortForwardSpoken,
  portForwardHead,
  portForwardSpoken,
  releasePortForwardSpoken,
} from './portForwardSpoken.ts'

describe('port forward spoken results', () => {
  test('names the pinned machine and port, and keeps errors word for word', () => {
    expect(portForwardSpoken({ state: 'ready', machine: 'Studio', port: 5173 })).toBe('Port 5173 on Studio is ready.')
    expect(portForwardSpoken({ state: 'waiting', machine: 'Studio', port: 5173, error: 'connection_refused' })).toBe('Port 5173 on Studio is forwarded. Nothing is answering there yet.')
    expect(portForwardSpoken({ state: 'waiting', machine: 'Studio', port: 5173, error: 'timed_out' })).toBe("Port 5173 on Studio is forwarded. The server didn't answer.")
    expect(portForwardSpoken({ state: 'blocked', machine: 'Studio', port: 5173 })).toBe("Port 5173 on Studio is forwarded, but the page can't be shown in a panel.")
    expect(portForwardSpoken({ state: 'invalid', error: 'Use a port between 1 and 65535.' })).toBe('Use a port between 1 and 65535.')
    expect(portForwardSpoken({ state: 'failed', error: 'Studio went away' })).toBe('Studio went away.')
  })

  test('one pane claims a line, an undelivered line hands over, and repeats queue again', () => {
    offerPortForwardSpoken('session-a', 'Use a port between 1 and 65535.')
    offerPortForwardSpoken('session-b', 'Port 3000 on Laptop is ready.')
    const first = portForwardHead('session-a')!
    expect(claimPortForwardSpoken('session-a', first.id, 'pane-1')).toBe(true)
    expect(claimPortForwardSpoken('session-a', first.id, 'pane-2')).toBe(false)
    releasePortForwardSpoken('session-a', first.id, 'pane-1')
    expect(claimPortForwardSpoken('session-a', first.id, 'pane-2')).toBe(true)
    finishPortForwardSpoken('session-a', first.id, 'pane-1')
    expect(portForwardHead('session-a')?.id).toBe(first.id)
    finishPortForwardSpoken('session-a', first.id, 'pane-2')
    expect(portForwardHead('session-a')).toBeNull()
    expect(portForwardHead('session-b')?.text).toBe('Port 3000 on Laptop is ready.')

    offerPortForwardSpoken('session-a', 'Use a port between 1 and 65535.')
    const repeat = portForwardHead('session-a')!
    expect(repeat.id).not.toBe(first.id)
    expect(claimPortForwardSpoken('session-a', repeat.id, 'pane-1')).toBe(true)
    finishPortForwardSpoken('session-a', repeat.id, 'pane-1')
    const other = portForwardHead('session-b')!
    expect(claimPortForwardSpoken('session-b', other.id, 'pane-1')).toBe(true)
    finishPortForwardSpoken('session-b', other.id, 'pane-1')
  })
})
