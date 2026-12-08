import type { Exposure, TailscaleAccessMode } from '../../../../packages/koko-client/src/types.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'

export const TAILSCALE_DOWNLOAD_URL = 'https://tailscale.com/download'
export const TAILSCALE_DNS_ADMIN_URL = 'https://login.tailscale.com/admin/dns'

export interface TailscaleModeOption {
  value: TailscaleAccessMode
  label: string
  unavailable: string | null
}

export interface TailscaleOnboardingModel {
  kind: 'not_installed' | 'not_running' | 'userspace_no_https' | 'magic_dns_disabled' | 'https_certs_disabled'
  tone: 'warn' | 'idle'
  title: string
  body: string
  steps: string[]
  action: { label: string; url: string }
  canRefresh: boolean
}

export function isLoopbackAddress(address: string): boolean {
  try {
    const host = new URL(address.trim()).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host)
  } catch {
    return false
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return ''
  }
}

function isSecureUrl(url: string): boolean {
  return url.startsWith('wss://') || url.startsWith('https://')
}

/** The address another device should use, matching the selected Tailscale mode when available. */
export function suggestedAddress(endpoints: string[], exposure: Exposure | null, profileUrl: string | null | undefined): string {
  const remote = endpoints.filter((url) => !isLoopbackAddress(url))
  const dnsHost = exposure?.tailscale_dns_name?.toLowerCase() ?? null
  const tsIp = exposure?.tailscale_ip ?? null
  const serveUrl =
    (exposure?.tailscale_serve_url && !isLoopbackAddress(exposure.tailscale_serve_url) ? exposure.tailscale_serve_url : undefined) ??
    remote.find(isSecureUrl)
  const magicDnsWs = remote.find((url) => {
    if (isSecureUrl(url)) return false
    const host = hostOf(url)
    return dnsHost ? host === dnsHost : host.endsWith('.ts.net')
  })
  const tailscaleIpWs = remote.find((url) => {
    if (isSecureUrl(url)) return false
    return tsIp ? hostOf(url) === tsIp : false
  })
  const mode = exposure?.tailscale_mode
  const picked =
    mode === 'magic_dns_https'
      ? serveUrl ?? magicDnsWs ?? tailscaleIpWs ?? remote[0]
      : mode === 'magic_dns_ws'
        ? magicDnsWs ?? serveUrl ?? tailscaleIpWs ?? remote[0]
        : mode === 'tailscale_ip_ws'
          ? tailscaleIpWs ?? magicDnsWs ?? serveUrl ?? remote[0]
          : serveUrl ?? magicDnsWs ?? tailscaleIpWs ?? remote[0]
  if (picked) return picked
  if (profileUrl && !isLoopbackAddress(profileUrl)) return profileUrl
  return ''
}

export function supportsTailscaleModes(exposure: Exposure): boolean {
  return exposure.tailscale_mode !== undefined || exposure.tailscale_installed !== undefined
}

export function canEnableTailscale(exposure: Exposure): boolean {
  if (!supportsTailscaleModes(exposure)) return Boolean(exposure.tailscale_ip)
  if (!exposure.tailscale_running) return false
  if (exposure.tailscale_ip) return true
  return Boolean(exposure.magic_dns_enabled && exposure.https_certs_enabled && exposure.tailscale_dns_name)
}

export function tailscaleModeOptions(exposure: Exposure): TailscaleModeOption[] {
  const installed = exposure.tailscale_installed ?? true
  const running = exposure.tailscale_running ?? Boolean(exposure.tailscale_ip)
  const hasIp = Boolean(exposure.tailscale_ip)
  const hasDns = Boolean(exposure.magic_dns_enabled && exposure.tailscale_dns_name)
  const hasHttps = Boolean(exposure.https_certs_enabled)

  const baseBlocked = !installed
    ? 'Install Tailscale first.'
    : !running
      ? 'Start Tailscale and sign in first.'
      : null

  return [
    {
      value: 'magic_dns_https',
      label: 'MagicDNS HTTPS',
      unavailable:
        baseBlocked ??
        (!hasDns
          ? 'Enable MagicDNS in Tailscale DNS settings.'
          : !hasHttps
            ? 'Enable HTTPS Certificates in Tailscale DNS settings.'
            : null),
    },
    {
      value: 'magic_dns_ws',
      label: 'MagicDNS WS',
      unavailable:
        baseBlocked ??
        (!hasIp
          ? 'Unavailable in Tailscale userspace mode (no bindable IP).'
          : !hasDns
            ? 'Enable MagicDNS in Tailscale DNS settings.'
            : null),
    },
    {
      value: 'tailscale_ip_ws',
      label: 'Tailscale IP',
      unavailable:
        baseBlocked ?? (!hasIp ? 'Unavailable in Tailscale userspace mode (no bindable IP).' : null),
    },
  ]
}

export function effectiveTailscaleMode(exposure: Exposure): TailscaleAccessMode {
  const options = tailscaleModeOptions(exposure)
  const requested = exposure.tailscale_mode ?? 'magic_dns_ws'
  if (options.find((o) => o.value === requested && !o.unavailable)) return requested
  return options.find((o) => !o.unavailable)?.value ?? requested
}

export function defaultEnableMode(exposure: Exposure): TailscaleAccessMode {
  const options = tailscaleModeOptions(exposure)
  const isAvailable = (mode: TailscaleAccessMode) => options.some((o) => o.value === mode && !o.unavailable)
  if (exposure.tailscale_mode && isAvailable(exposure.tailscale_mode)) return exposure.tailscale_mode
  if (isAvailable('magic_dns_ws')) return 'magic_dns_ws'
  if (isAvailable('magic_dns_https')) return 'magic_dns_https'
  return 'tailscale_ip_ws'
}

export function tailscaleSummaryHint(exposure: Exposure): string {
  if (!supportsTailscaleModes(exposure)) {
    return exposure.tailscale_ip
      ? exposure.tailscale
        ? `Devices on your tailnet connect to ${exposure.tailscale_ip} directly.`
        : 'Lets phones and other devices on your tailnet pair without a tunnel.'
      : 'Tailscale is not running on this machine.'
  }
  if (!exposure.tailscale_installed) return 'Install Tailscale so your phone can pair without an SSH tunnel.'
  if (!exposure.tailscale_running) {
    return exposure.tailscale_detail
      ? `${exposure.tailscale_detail}. Sign in to pair over Tailscale.`
      : 'Sign in to Tailscale to pair over your tailnet.'
  }
  if (!exposure.tailscale) return 'Lets phones on your tailnet pair without an SSH tunnel.'
  if (exposure.tailscale_mode === 'magic_dns_https' && exposure.tailscale_serve_url) {
    const clean = exposure.tailscale_serve_url.replace(/^wss:\/\//, '').replace(/\/ws$/, '')
    return `Phones connect via ${clean} (HTTPS).`
  }
  if (exposure.tailscale_mode === 'magic_dns_ws' && exposure.tailscale_dns_name) {
    return `Phones connect via ${exposure.tailscale_dns_name} (MagicDNS WS).`
  }
  if (exposure.tailscale_ip) {
    return `Devices on your tailnet connect to ${exposure.tailscale_ip} directly.`
  }
  return 'Reachable over Tailscale.'
}

export function tailscaleModeCaption(exposure: Exposure, mode: TailscaleAccessMode): string {
  if (mode === 'magic_dns_https') {
    if (exposure.tailscale_serve_port && exposure.tailscale_serve_port !== 443) {
      return `Koko automatically configures Tailscale Serve on HTTPS port ${exposure.tailscale_serve_port} (preserving port 443).`
    }
    return 'Koko automatically configures Tailscale Serve over HTTPS (wss://) for Android, iOS, and desktop.'
  }
  if (mode === 'magic_dns_ws') {
    return 'Uses your MagicDNS *.ts.net name directly on the Tailscale listener (works on Android and iOS without Tailscale Serve).'
  }
  return 'Uses your raw 100.x Tailscale IP directly (desktop/iOS only; Android blocks raw IP cleartext connections).'
}

export function tailscaleOnboarding(exposure: Exposure): TailscaleOnboardingModel | null {
  if (!supportsTailscaleModes(exposure)) return null
  if (!exposure.tailscale_installed) {
    return {
      kind: 'not_installed',
      tone: 'warn',
      title: 'Tailscale is not installed',
      body: 'Install Tailscale on this computer and your phone, and sign in to the same account to pair from anywhere.',
      steps: [
        'Download and install Tailscale on this computer.',
        'Open Tailscale and sign in to your account.',
        'Come back here and click Check again.',
      ],
      action: { label: 'Get Tailscale', url: TAILSCALE_DOWNLOAD_URL },
      canRefresh: true,
    }
  }
  if (!exposure.tailscale_running) {
    return {
      kind: 'not_running',
      tone: 'warn',
      title: exposure.tailscale_detail || 'Tailscale is not running',
      body: 'Open Tailscale on this computer and sign in, then check again to pair over MagicDNS or HTTPS.',
      steps: [
        'Open the Tailscale app and make sure it is connected.',
        'Make sure MagicDNS is enabled in your Tailscale DNS settings (on by default for new tailnets).',
        'Click Check again below.',
      ],
      action: { label: 'Open Tailscale DNS settings', url: TAILSCALE_DNS_ADMIN_URL },
      canRefresh: true,
    }
  }
  if (!exposure.tailscale_ip && (!exposure.magic_dns_enabled || !exposure.https_certs_enabled)) {
    return {
      kind: 'userspace_no_https',
      tone: 'warn',
      title: 'Tailscale has no local address to bind',
      body: 'Tailscale is running in userspace mode without a network interface IP. Enable MagicDNS and HTTPS Certificates so Koko can expose pairing automatically via Tailscale Serve.',
      steps: [
        'Open Tailscale DNS settings in your browser.',
        'Enable MagicDNS and HTTPS Certificates.',
        'Click Check again, then choose MagicDNS HTTPS.',
      ],
      action: { label: 'Open Tailscale DNS settings', url: TAILSCALE_DNS_ADMIN_URL },
      canRefresh: true,
    }
  }
  if (!exposure.magic_dns_enabled || !exposure.tailscale_dns_name) {
    return {
      kind: 'magic_dns_disabled',
      tone: 'warn',
      title: 'Enable MagicDNS for Android pairing',
      body: 'Android release builds block raw IP addresses like 100.x.x.x. Turn on MagicDNS in Tailscale so your phone can connect to a *.ts.net address.',
      steps: [
        'Open Tailscale DNS settings in your browser.',
        'Click Enable MagicDNS (and optionally Enable HTTPS Certificates for wss://).',
        'Click Check again below.',
      ],
      action: { label: 'Open Tailscale DNS settings', url: TAILSCALE_DNS_ADMIN_URL },
      canRefresh: true,
    }
  }
  if (!exposure.https_certs_enabled) {
    return {
      kind: 'https_certs_disabled',
      tone: 'idle',
      title: 'Want encrypted wss:// (HTTPS) pairing?',
      body: 'MagicDNS WS is ready and works on Android & iOS. To also unlock MagicDNS HTTPS (automatic Tailscale Serve), enable HTTPS Certificates in Tailscale.',
      steps: [
        'Open Tailscale DNS settings.',
        'Under HTTPS Certificates, click Enable HTTPS.',
        'Click Check again, then switch to MagicDNS HTTPS.',
      ],
      action: { label: 'Open Tailscale DNS settings', url: TAILSCALE_DNS_ADMIN_URL },
      canRefresh: true,
    }
  }
  return null
}

export function extractTailscaleActionUrl(error: unknown): string | null {
  const message = errorMessage(error)
  const match = message.match(/https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i)
  if (!match) return null
  return match[0].replace(/[.,;!?)]+$/, '')
}
