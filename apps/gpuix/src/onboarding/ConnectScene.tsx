// Step 4 of 4 (Connect & Launch): centered, content-fitted layout for Koko network (Tailscale),
// desktop alerts, mobile pairing, and a concise launch summary. Zero stretched empty containers.
import { useWindowSize } from '@gpuix/react'
import { useEffect, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { pairingInvitation } from '../../../../packages/koko-client/src/address.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { isLoopbackAddress, suggestedAddress } from '../environments/pairingAccess.ts'
import { pairingQrSvg } from '../environments/qr.ts'
import { configDir } from '../environments/registry.ts'
import { Icon } from '../icons.tsx'
import { ICON_SETS, useIconSet } from '../icons/iconSets.ts'
import { Button } from '../kit/Button.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Switch } from '../kit/Switch.tsx'
import { recordIntroChoice, tailscaleGuide, tailscaleNote } from '../machines/intro.ts'
import { setNetworkEnabled, useNetwork, useTailscaleSetup } from '../machines/network.ts'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { updateSettings, useSettings } from '../settings/store.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient } from '../state.ts'
import { getResolvedThemeDef } from '../theme/store.ts'
import { copyText } from '../transcript/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { useAgents } from './agentsStore.ts'
import { finishFlow, goFrom } from './flow.ts'
import { AGENT_NAMES } from './model.ts'
import { getImportSummary, useImportSummary } from './projectsStore.ts'
import { canvasColor, SceneHeading, useScenePrimary } from './sceneKit.tsx'
import { STEP_FOOTER_H, StepFooter } from './StepFooter.tsx'
import { STEP_BAR_H } from './Welcome.tsx'

export function ConnectScene() {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1440
  const height = size?.height ?? 900

  const { settings } = useSettings()
  const agentsView = useAgents()
  const importSummary = useImportSummary()
  const activeTheme = getResolvedThemeDef(t.variant)
  const iconSetId = useIconSet()
  const iconLabel = ICON_SETS.find((s) => s.id === iconSetId)?.label ?? iconSetId

  // Live Tailscale network status
  const net = useNetwork()
  useTailscaleSetup(net)
  const tsNote = tailscaleNote(net.status?.tailscale, net.statusFailed)
  const tsGuide = tailscaleGuide[tsNote] ?? tailscaleGuide.unknown
  const peers = (net.status?.members ?? []).filter((m) => !m.is_self)
  const netOn = !!net.status?.enabled

  // Live Mobile Pairing QR
  const [qrSvg, setQrSvg] = useState<string | null>(null)
  const [inviteText, setInviteText] = useState<string>('')
  const [qrBusy, setQrBusy] = useState(false)
  useEffect(() => {
    const client = getClient()
    if (!client || client.status !== 'open') return
    let live = true
    setQrBusy(true)
    void Promise.all([
      client.call('access.exposure.get', {}).catch(() => null),
      client.call('access.pairing.create', { role: 'operator', expires_in_secs: 600 }).catch(() => null),
    ]).then(([exposure, pair]) => {
      if (!live || !pair) return
      const addr = suggestedAddress(pair.endpoints, exposure, activeEnvironment().local ? null : client.endpoint.url)
      if (!addr || isLoopbackAddress(addr) || !client.info) return
      const url = pairingInvitation(addr, pair.code, client.info.environment_id)
      setInviteText(url)
      try { setQrSvg(pairingQrSvg(url)) } catch { setQrSvg(null) }
    }).finally(() => { if (live) setQrBusy(false) })
    return () => { live = false }
  }, [])

  // System notification permission status
  const [notifPerm, setNotifPerm] = useState<NotificationStatus>('not-determined')
  useEffect(() => {
    let live = true
    void notifications.status().then((s) => { if (live) setNotifPerm(s) }).catch(() => { if (live) setNotifPerm('unsupported') })
    return () => { live = false }
  }, [])

  const toggleNotifications = async (enabled: boolean) => {
    void updateSettings({ notifications: enabled })
    if (enabled && notifPerm !== 'granted' && notifPerm !== 'unsupported') {
      try {
        const next = await notifications.requestPermission()
        setNotifPerm(next)
      } catch { /* user dismissed OS prompt */ }
    }
  }

  const toggleNetwork = (enabled: boolean) => {
    void setNetworkEnabled(enabled).then(() => {
      recordIntroChoice(configDir(), enabled ? 'on' : 'later')
    }, (error) => {
      toastProblem(error, { action: enabled ? 'turn on Koko network' : 'turn off Koko network' })
    })
  }

  const launch = () => {
    // Record network intro decision so NetworkIntro.tsx never ambushes the user 1.2s after onboarding.
    recordIntroChoice(configDir(), netOn ? 'on' : 'later')
    finishFlow('built', getImportSummary().recentProjectId)
  }
  useScenePrimary('connect', launch)

  const stacked = width < 920
  const padX = 32
  const stageW = Math.min(880, Math.max(320, width - padX * 2))
  const availH = Math.max(440, height - STEP_BAR_H - STEP_FOOTER_H)
  const centerVertically = !stacked && availH > 540
  const panelBg = dark ? '#131316' : '#FFFFFF'
  const badgeBg = dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(21, 21, 21, 0.05)'
  const accentInk = dark ? KOKO_COLORS.lime : '#526D28'
  const readyNames = agentsView.ready.map((k) => `${AGENT_NAMES[k]}${k === agentsView.default ? ' (default)' : ''}`)
  const statusDot = tsNote === 'connected' ? t.green : netOn && tsNote !== 'checking' ? t.warning : t.textTertiary

  return (
    <div
      testId="onboarding-connect-scene"
      style={{
        position: 'absolute',
        left: 0,
        top: STEP_BAR_H,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: canvasColor(t),
      }}
    >
      {/* Centered, content-fitted stage */}
      <div
        style={{
          flexGrow: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: centerVertically ? 'center' : 'flex-start',
          paddingLeft: padX,
          paddingRight: padX,
          paddingTop: centerVertically ? 0 : 24,
          paddingBottom: centerVertically ? 0 : 24,
          overflowY: 'scroll',
        }}
      >
        <div
          style={{
            width: stageW,
            display: 'flex',
            flexDirection: 'column',
            gap: 20,
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <SceneHeading id="connect" label="Connect and launch">
              <div style={{ width: '100%', display: 'flex', alignItems: 'flex-start' }}>
                <Label color={t.text} size={24} lineHeight={30} weight={700}>Connect & launch</Label>
              </div>
            </SceneHeading>
            <Label color={t.textSecondary} size={13.5} lineHeight={19}>
              Optional device sync and alerts. Change anything later in Settings.
            </Label>
          </div>

          {/* Asymmetric 2-column content-fitted layout with equalized bottom edges */}
          <div
            style={{
              display: 'flex',
              flexDirection: stacked ? 'column' : 'row',
              alignItems: 'stretch',
              gap: 18,
            }}
          >
            {/* Left column: Grouped Network & Alerts rows (single hairline surface, zero empty void) */}
            <div
              style={{
                flexGrow: 1,
                minWidth: 0,
                borderRadius: 14,
                backgroundColor: panelBg,
                borderWidth: 1,
                borderColor: t.cardEdge,
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              {/* Row 1: Koko network (Tailscale) */}
              <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                  <div
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 9,
                      backgroundColor: badgeBg,
                      borderWidth: 1,
                      borderColor: t.borderLight,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <Icon source={N.globe} size={16} color={netOn ? accentInk : t.iconSecondary} />
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
                    <Label color={t.text} size={14} lineHeight={19} weight={600}>Koko network</Label>
                    <Label color={t.textSecondary} size={12} lineHeight={17}>
                      Sync agents, terminals, and encrypted env files across machines.
                    </Label>
                  </div>
                  <Switch
                    testId="onboarding-network-toggle"
                    aria-label="Turn on Koko network"
                    disabled={net.busy === 'enabled' || net.unavailable}
                    checked={netOn}
                    onCheckedChange={toggleNetwork}
                  />
                </div>

                {/* Inline Tailscale status strip */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'flex-start',
                    gap: 9,
                    paddingLeft: 12,
                    paddingRight: 12,
                    paddingTop: 10,
                    paddingBottom: 10,
                    borderRadius: 10,
                    backgroundColor: t.surface,
                    borderWidth: 1,
                    borderColor: t.borderLight,
                  }}
                >
                  <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: statusDot, marginTop: 5, flexShrink: 0 }} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
                    <Label color={t.text} size={12.5} lineHeight={17} weight={600}>{!netOn && tsNote !== 'connected' ? 'Off' : tsGuide.title}</Label>
                    <Label color={t.textSecondary} size={11.5} lineHeight={16} style={{ whiteSpace: 'normal' }}>
                      {!netOn
                        ? tsNote === 'connected'
                          ? 'Ready on this machine. Switch on Koko network to sync.'
                          : 'Turn on Koko network to sync with your other machines.'
                        : peers.length > 0
                          ? `${peers.length} other ${peers.length === 1 ? 'machine' : 'machines'} reachable on tailnet.`
                          : tsNote === 'connected'
                            ? 'Ready on this machine.'
                            : tsGuide.action}
                    </Label>
                  </div>
                </div>

                {peers.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {peers.slice(0, 4).map((peer) => (
                      <div
                        key={peer.machine_id}
                        style={{
                          display: 'flex',
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 6,
                          height: 28,
                          paddingLeft: 10,
                          paddingRight: 10,
                          borderRadius: 8,
                          backgroundColor: t.surface,
                          borderWidth: 1,
                          borderColor: t.borderLight,
                        }}
                      >
                        <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.green }} />
                        <Label color={t.text} size={12} lineHeight={16} weight={500} truncate>{peer.name}</Label>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ height: 1, backgroundColor: t.borderLight }} />

              {/* Row 2: Desktop notifications */}
              <div style={{ padding: 18, display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <div
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 9,
                    backgroundColor: badgeBg,
                    borderWidth: 1,
                    borderColor: t.borderLight,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <Icon source={N.bell} size={16} color={settings?.notifications ? accentInk : t.iconSecondary} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
                  <Label color={t.text} size={13.5} lineHeight={18} weight={600}>Desktop notifications</Label>
                  <Label color={t.textSecondary} size={12} lineHeight={16}>Alert when an agent finishes or fails.</Label>
                </div>
                <Switch
                  testId="onboarding-notifications"
                  aria-label="Desktop notifications"
                  checked={settings?.notifications ?? false}
                  onCheckedChange={(checked) => void toggleNotifications(checked)}
                />
              </div>

              <div style={{ height: 1, backgroundColor: t.borderLight }} />

              {/* Row 3: Only when a thread needs you */}
              <div
                style={{
                  padding: 18,
                  display: 'flex',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                  opacity: settings?.notifications ? 1 : 0.5,
                }}
              >
                <div
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 9,
                    backgroundColor: badgeBg,
                    borderWidth: 1,
                    borderColor: t.borderLight,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <Icon source={N.mention} size={16} color={t.iconSecondary} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
                  <Label color={t.text} size={13.5} lineHeight={18} weight={600}>Only when a thread needs you</Label>
                  <Label color={t.textSecondary} size={12} lineHeight={16}>Skip finished turns; notify approvals and questions.</Label>
                </div>
                <Switch
                  testId="onboarding-notifications-needs-you"
                  aria-label="Only when a thread needs you"
                  disabled={!(settings?.notifications ?? false)}
                  checked={settings?.notifications_needs_you_only ?? false}
                  onCheckedChange={(notifications_needs_you_only) => void updateSettings({ notifications_needs_you_only })}
                />
              </div>
            </div>

            {/* Right column: Mobile pairing + Setup summary (tight content-fitted stack) */}
            <div style={{ width: stacked ? stageW : 340, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Pair your phone */}
              <div
                style={{
                  borderRadius: 14,
                  backgroundColor: panelBg,
                  borderWidth: 1,
                  borderColor: t.cardEdge,
                  padding: 18,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 14,
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <div
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 9,
                      backgroundColor: badgeBg,
                      borderWidth: 1,
                      borderColor: t.borderLight,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <Icon source={N.continueMachine} size={16} color={t.iconSecondary} />
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
                    <Label color={t.text} size={14} lineHeight={19} weight={600}>Pair your phone</Label>
                    <Label color={t.textSecondary} size={11.5} lineHeight={16}>Approve runs and read diffs on mobile.</Label>
                  </div>
                </div>

                {qrSvg ? (
                  <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                    <div style={{ width: 112, height: 112, borderRadius: 10, backgroundColor: '#FFFFFF', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                      <svg testId="onboarding-pair-qr" source={qrSvg} style={{ width: 98, height: 98, color: '#141414' }} />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexGrow: 1, minWidth: 0 }}>
                      <Label color={t.text} size={12.5} lineHeight={17} weight={600}>Scan in Koko Mobile</Label>
                      <Label color={t.textSecondary} size={11.5} lineHeight={16} style={{ whiteSpace: 'normal' }}>
                        End-to-end encrypted via this machine.
                      </Label>
                    </div>
                  </div>
                ) : qrBusy ? (
                  <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 2, paddingBottom: 2 }}>
                    <Spinner size={14} color={t.textSecondary} />
                    <Label color={t.textSecondary} size={12} lineHeight={16}>Checking pairing address…</Label>
                  </div>
                ) : (
                  <Label color={t.textSecondary} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>
                    Generate an encrypted pairing code for iOS or Android over LAN or Tailscale.
                  </Label>
                )}

                <div style={{ display: 'flex', flexDirection: 'row', gap: 8 }}>
                  {inviteText && (
                    <Button variant="secondary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => { void copyText(inviteText).then((ok) => { if (ok) toast.success('Pairing link copied.') }) }}>
                      Copy link
                    </Button>
                  )}
                  <Button
                    testId="onboarding-pair-open"
                    variant={qrSvg ? 'ghost' : 'secondary'}
                    size="sm"
                    style={{ flexGrow: 1, minWidth: 0 }}
                    onClick={() => showEnvironmentDialog({ kind: 'pair' })}
                  >
                    {qrSvg ? 'Pairing options' : 'Generate pairing code'}
                  </Button>
                </div>
              </div>

              {/* Setup recap */}
              <div
                style={{
                  flexGrow: 1,
                  borderRadius: 14,
                  backgroundColor: panelBg,
                  borderWidth: 1,
                  borderColor: t.cardEdge,
                  padding: 16,
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                  <Icon source={N.circleCheck} size={14} color={accentInk} />
                  <Label color={accentInk} size={12.5} lineHeight={17} weight={600}>Setup so far</Label>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                  <RecapRow label="Agents" value={readyNames.length > 0 ? readyNames.join(', ') : 'None connected yet'} />
                  <RecapRow
                    label="Projects"
                    value={`${importSummary.projects > 0 ? `${importSummary.projects} importing` : 'None imported'}${settings?.worktrees_default ? ' · Worktrees' : ''}`}
                  />
                  <RecapRow label="Style" value={`${activeTheme.name} · ${iconLabel}`} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <StepFooter
        backLabel="Look & Feel"
        onBack={() => goFrom('connect', 'style')}
        primaryLabel="Start building"
        primaryTestId="onboarding-done"
        showSkip={false}
        onPrimary={launch}
      />
    </div>
  )
}

function RecapRow({ label, value }: { label: string; value: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{label}</Label>
      <Label color={t.text} size={12} lineHeight={16} weight={500} truncate style={{ textAlign: 'right', flexGrow: 1, minWidth: 0 }}>{value}</Label>
    </div>
  )
}
