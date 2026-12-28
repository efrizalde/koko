import { describe, expect, test } from 'bun:test'
import { explain } from './ssh.ts'

describe('SSH connection failures (#214)', () => {
  test('a port that never connected and a handshake that stalled read differently and name the host and port', () => {
    expect(explain('me@db', 255, 'ssh: connect to host 10.0.0.9 port 2222: Connection timed out')).toBe('10.0.0.9 port 2222 never answered. Check the address, and that no firewall or security group blocks that port')
    expect(explain('me@db', 255, 'ssh: connect to host db port 22: No route to host')).toContain('db port 22 never answered')
    expect(explain('me@db', 255, 'ssh: connect to host 127.0.0.1 port 2299: Connection refused')).toBe('127.0.0.1 refused the connection on port 2299. Check that SSH runs there and listens on that port')
    expect(explain('me@db', 255, 'Connection timed out during banner exchange')).toBe('me@db accepted the connection, but its SSH service did not answer in time. The service may be down or overloaded')
    expect(explain('me@db', 255, 'kex_exchange_identification: read: Connection reset by peer')).toContain('closed the connection before SSH could start')
    expect(explain('me@db', 255, 'Connection closed by 10.0.0.9 port 22')).toContain('closed the connection before SSH could start')
  })
})
