import { expect, test } from 'bun:test'
import type { Exposure } from '../../../../packages/koko-client/src/types.ts'
import {
  canEnableTailscale,
  defaultEnableMode,
  effectiveTailscaleMode,
  extractTailscaleActionUrl,
  isLoopbackAddress,
  suggestedAddress,
  tailscaleModeOptions,
  tailscaleOnboarding,
  tailscaleSummaryHint,
} from './pairingAccess.ts'

function fullExposure(overrides: Partial<Exposure> = {}): Exposure {
  return {
    tailscale: true,
    tailscale_ip: '100.121.238.68',
    listeners: ['127.0.0.1:4173', '100.121.238.68:4173'],
    tailscale_installed: true,
    tailscale_running: true,
    tailscale_detail: null,
    tailscale_dns_name: '7prox.tail910c92.ts.net',
    magic_dns_enabled: true,
    https_certs_enabled: true,
    tailscale_mode: 'magic_dns_ws',
    tailscale_serve_url: null,
    tailscale_serve_port: null,
    ...overrides,
  }
}

test('isLoopbackAddress detects localhost, .localhost, ::1, and 127.0.0.0/8', () => {
  expect(isLoopbackAddress('ws://127.0.0.1:4173/ws')).toBe(true)
  expect(isLoopbackAddress('http://localhost:4173')).toBe(true)
  expect(isLoopbackAddress('ws://dev.localhost:4173/ws')).toBe(true)
  expect(isLoopbackAddress('ws://[::1]:4173/ws')).toBe(true)
  expect(isLoopbackAddress('ws://7prox.tail910c92.ts.net:4173/ws')).toBe(false)
})

test('suggestedAddress honors all 3 Tailscale modes and legacy daemons', () => {
  const endpoints = [
    'wss://7prox.tail910c92.ts.net:8443/ws',
    'ws://7prox.tail910c92.ts.net:4173/ws',
    'ws://100.121.238.68:4173/ws',
    'ws://127.0.0.1:4173/ws',
  ]

  expect(
    suggestedAddress(
      endpoints,
      fullExposure({ tailscale_mode: 'magic_dns_https', tailscale_serve_url: 'wss://7prox.tail910c92.ts.net:8443/ws' }),
      null,
    ),
  ).toBe('wss://7prox.tail910c92.ts.net:8443/ws')

  expect(
    suggestedAddress(endpoints, fullExposure({ tailscale_mode: 'magic_dns_ws' }), null),
  ).toBe('ws://7prox.tail910c92.ts.net:4173/ws')

  expect(
    suggestedAddress(endpoints, fullExposure({ tailscale_mode: 'tailscale_ip_ws' }), null),
  ).toBe('ws://100.121.238.68:4173/ws')

  // Legacy daemon without tailscale_mode preserves encrypted-first behavior and falls back to tailscale_ip.
  const legacy: Exposure = { tailscale: true, tailscale_ip: '100.121.238.68', listeners: ['127.0.0.1:4173'] }
  expect(suggestedAddress(['ws://100.121.238.68:4173/ws', 'ws://127.0.0.1:4173/ws'], legacy, null)).toBe('ws://100.121.238.68:4173/ws')
  expect(suggestedAddress(['ws://127.0.0.1:4173/ws'], legacy, 'wss://remote.example/ws')).toBe('wss://remote.example/ws')
})

test('tailscaleModeOptions disables only unsupported modes with clear tooltips', () => {
  const ready = tailscaleModeOptions(fullExposure())
  expect(ready.every((o) => o.unavailable === null)).toBe(true)

  const noCerts = tailscaleModeOptions(fullExposure({ https_certs_enabled: false }))
  expect(noCerts.find((o) => o.value === 'magic_dns_https')?.unavailable).toContain('HTTPS Certificates')
  expect(noCerts.find((o) => o.value === 'magic_dns_ws')?.unavailable).toBeNull()
  expect(noCerts.find((o) => o.value === 'tailscale_ip_ws')?.unavailable).toBeNull()

  const noMagicDns = tailscaleModeOptions(fullExposure({ magic_dns_enabled: false, https_certs_enabled: false, tailscale_dns_name: null }))
  expect(noMagicDns.find((o) => o.value === 'magic_dns_https')?.unavailable).toContain('MagicDNS')
  expect(noMagicDns.find((o) => o.value === 'magic_dns_ws')?.unavailable).toContain('MagicDNS')
  expect(noMagicDns.find((o) => o.value === 'tailscale_ip_ws')?.unavailable).toBeNull()

  const userspaceReady = fullExposure({ tailscale_ip: null, tailscale_mode: 'magic_dns_https' })
  const userspaceOpts = tailscaleModeOptions(userspaceReady)
  expect(userspaceOpts.find((o) => o.value === 'magic_dns_https')?.unavailable).toBeNull()
  expect(userspaceOpts.find((o) => o.value === 'magic_dns_ws')?.unavailable).toContain('userspace')
  expect(userspaceOpts.find((o) => o.value === 'tailscale_ip_ws')?.unavailable).toContain('userspace')
  expect(canEnableTailscale(userspaceReady)).toBe(true)
  expect(defaultEnableMode(userspaceReady)).toBe('magic_dns_https')
})

test('tailscaleOnboarding covers not_installed, not_running, userspace_no_https, magic_dns_disabled, https_certs_disabled, and ready', () => {
  expect(tailscaleOnboarding({ tailscale: false, tailscale_ip: null, listeners: ['127.0.0.1:4173'] })).toBeNull()

  expect(tailscaleOnboarding(fullExposure({ tailscale: false, tailscale_installed: false, tailscale_running: false, tailscale_ip: null }))?.kind).toBe('not_installed')
  expect(tailscaleOnboarding(fullExposure({ tailscale: false, tailscale_running: false, tailscale_detail: 'Tailscale needs you to sign in', tailscale_ip: null }))?.kind).toBe('not_running')
  expect(tailscaleOnboarding(fullExposure({ tailscale_ip: null, magic_dns_enabled: false, https_certs_enabled: false }))?.kind).toBe('userspace_no_https')
  expect(tailscaleOnboarding(fullExposure({ magic_dns_enabled: false, https_certs_enabled: false }))?.kind).toBe('magic_dns_disabled')
  const certsOff = tailscaleOnboarding(fullExposure({ https_certs_enabled: false }))
  expect(certsOff?.kind).toBe('https_certs_disabled')
  expect(certsOff?.tone).toBe('idle')
  expect(tailscaleOnboarding(fullExposure())).toBeNull()
})

test('defaultEnableMode, effectiveTailscaleMode, summary hint, and action URL extraction', () => {
  expect(defaultEnableMode(fullExposure({ tailscale_mode: 'magic_dns_https' }))).toBe('magic_dns_https')
  expect(effectiveTailscaleMode(fullExposure({ tailscale_mode: 'magic_dns_https', https_certs_enabled: false }))).toBe('magic_dns_ws')
  expect(
    tailscaleSummaryHint(
      fullExposure({ tailscale_mode: 'magic_dns_https', tailscale_serve_url: 'wss://7prox.tail910c92.ts.net:8443/ws' }),
    ),
  ).toBe('Phones connect via 7prox.tail910c92.ts.net:8443 (HTTPS).')
  expect(
    extractTailscaleActionUrl(
      Error('Tailscale Serve failed: Serve is not enabled on your tailnet. To enable, visit https://login.tailscale.com/f/serve?node=abc123.'),
    ),
  ).toBe('https://login.tailscale.com/f/serve?node=abc123')
  expect(extractTailscaleActionUrl(Error('Something else'))).toBeNull()
})
