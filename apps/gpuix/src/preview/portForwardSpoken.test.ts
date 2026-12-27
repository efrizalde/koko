import { describe, expect, test } from 'bun:test'
import {
  claimPortForwardSpoken,
  finishPortForwardSpoken,
  offerPortForwardSpoken,
  portForwardHead,
  portForwardSettledSpoken,
  portForwardSpoken,
  releasePortForwardSpoken,
} from './portForwardSpoken.ts'

describe('port forward spoken results', () => {
  test('names the pinned machine and port, and keeps errors word for word', () => {
    expect(portForwardSpoken({ state: 'forwarded', machine: 'Studio', port: 5173 })).toBe('Port 5173 on Studio is forwarded.')
    expect(portForwardSpoken({ state: 'invalid', error: 'Use a port between 1 and 65535.' })).toBe('Use a port between 1 and 65535.')
    expect(portForwardSpoken({ state: 'failed', error: 'Studio went away' })).toBe('Studio went away.')
  })

  test('a landed forward whose remote port refuses speaks forwarded, never ready', () => {
    // ports.forward binds the local listener and the forwarded path skips
    // the reachability probe, so the attempt settles opened with load ready
    // even when nothing answers on the remote port.
    const line = portForwardSettledSpoken(true, 'Studio', 5173)
    expect(line).toBe('Port 5173 on Studio is forwarded.')
    expect(line).not.toContain('ready')
    expect(portForwardSettledSpoken(false, 'Studio', 5173, 'Studio went away')).toBe('Studio went away.')
    expect(portForwardSettledSpoken(false, 'Studio', 5173)).toBe('Could not forward port 5173 from Studio.')
  })

  test('one pane claims a line, an undelivered line hands over, and repeats queue again', () => {
    offerPortForwardSpoken('session-a', 'Use a port between 1 and 65535.')
    offerPortForwardSpoken('session-b', 'Port 3000 on Laptop is forwarded.')
    const first = portForwardHead('session-a')!
    expect(claimPortForwardSpoken('session-a', first.id, 'pane-1')).toBe(true)
    expect(claimPortForwardSpoken('session-a', first.id, 'pane-2')).toBe(false)
    releasePortForwardSpoken('session-a', first.id, 'pane-1')
    expect(claimPortForwardSpoken('session-a', first.id, 'pane-2')).toBe(true)
    finishPortForwardSpoken('session-a', first.id, 'pane-1')
    expect(portForwardHead('session-a')?.id).toBe(first.id)
    finishPortForwardSpoken('session-a', first.id, 'pane-2')
    expect(portForwardHead('session-a')).toBeNull()
    expect(portForwardHead('session-b')?.text).toBe('Port 3000 on Laptop is forwarded.')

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
