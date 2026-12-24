// Step 4 of 4 (Connect & Launch): optional Mobile QR pairing, Tailscale Koko network
// (retiring the post-onboarding NetworkIntro ambush modal cleanly), desktop notifications,
// and a concise setup recap before launching straight into the workbench.
import { useWindowSize } from '@gpuix/react'
import { useEffect, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { pairingInvitation } from '../../../../packages/koko-client/src/address.ts'
import { isLoopbackAddress, suggestedAddress } from '../environments/pairingAccess.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { pairingQrSvg } from '../environments/qr.ts'
import { configDir } from '../environments/registry.ts'
import { ICON_SETS, useIconSet } from '../icons/iconSets.ts'
import { Button } from '../kit/Button.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Switch } from '../kit/Switch.tsx'
import { recordIntroChoice, tailscaleGuide, tailscaleNote } from '../machines/intro.ts'
import { setNetworkEnabled, useNetwork, useTailscaleSetup } from '../machines/network.ts'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import { toastProblem } from '../problems/toast.ts'
import { updateSettings, useSettings } from '../settings/store.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient } from '../state.ts'
import { getResolvedThemeDef } from '../theme/store.ts'
import { copyText } from '../transcript/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { useAgents } from './agentsStore.ts'
import { finishFlow, goFrom } from './flow.ts'
import { AGENT_NAMES } from './model.ts'
import { getImportSummary, useImportSummary } from './projectsStore.ts'
import { SceneHeading, useScenePrimary } from './sceneKit.tsx'
import { STEP_FOOTER_H, StepFooter } from './StepFooter.tsx'
import { STEP_BAR_H } from './Welcome.tsx'

export function ConnectScene() {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1280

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

  const stacked = width < 1040
  const padX = 36
  const gap = 18
  const cardBg = dark ? '#161619' : '#FFFFFF'
  const readyNames = agentsView.ready.map((k) => `${AGENT_NAMES[k]}${k === agentsView.default ? ' (default)' : ''}`)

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
        backgroundColor: dark ? '#151515' : '#F1F0EA',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: padX, paddingRight: padX, paddingTop: 22, paddingBottom: 16, flexShrink: 0 }}>
        <SceneHeading id="connect" label="Connect your devices, or launch right in">
          <div style={{ width: '100%', display: 'flex', alignItems: 'flex-start' }}>
            <Label color={t.text} size={26} lineHeight={32} weight={700}>Connect your devices, or launch right in</Label>
          </div>
        </SceneHeading>
        <Label color={t.textSecondary} size={13.5} lineHeight={19}>
          Everything here is optional. Setting it now replaces post-setup popups so your workspace stays quiet.
        </Label>
      </div>

      <div
        style={{
          flexGrow: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: stacked ? 'column' : 'row',
          gap,
          paddingLeft: padX,
          paddingRight: padX,
          paddingBottom: 20,
          overflowY: 'scroll',
        }}
      >
        {/* Panel 1: Pair your phone */}
        <div
          style={{
            flexGrow: 1,
            flexBasis: 0,
            minWidth: 0,
            borderRadius: 14,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: t.cardEdge,
            padding: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <Label color={t.text} size={15} lineHeight={21} weight={600}>Pair your phone</Label>
          <Label color={t.textSecondary} size={12.5} lineHeight={18}>
            Approve agent runs, read diffs, and queue follow-ups from Koko on iOS or Android.
          </Label>

          <div style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, paddingTop: 8, paddingBottom: 8 }}>
            {qrSvg ? (
              <div style={{ width: 144, height: 144, borderRadius: 12, backgroundColor: '#FFFFFF', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <svg testId="onboarding-pair-qr" source={qrSvg} style={{ width: 126, height: 126, color: '#141414' }} />
              </div>
            ) : (
              <div style={{ width: 144, height: 144, borderRadius: 12, padding: 14, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {qrBusy ? (
                  <Spinner size={18} color={t.textSecondary} />
                ) : (
                  <Label color={t.textTertiary} size={11.5} lineHeight={16} style={{ textAlign: 'center', whiteSpace: 'normal', width: 116 }}>
                    Open Pairing options below to generate a code.
                  </Label>
                )}
              </div>
            )}
            <Label color={t.text} size={12} lineHeight={16} weight={500}>Open Koko Mobile › Scan pairing code</Label>
            <Label color={t.textTertiary} size={11.5} lineHeight={16}>End-to-end encrypted via this machine.</Label>
          </div>

          <div style={{ display: 'flex', flexDirection: 'row', gap: 8 }}>
            {inviteText && (
              <Button variant="secondary" size="sm" block onClick={() => { copyText(inviteText); toast.success('Pairing link copied.') }}>
                Copy link
              </Button>
            )}
            <Button testId="onboarding-pair-open" variant="ghost" size="sm" block onClick={() => showEnvironmentDialog({ kind: 'pair' })}>
              Pairing options
            </Button>
          </div>
        </div>

        {/* Panel 2: Koko network (Tailscale) */}
        <div
          style={{
            flexGrow: 1,
            flexBasis: 0,
            minWidth: 0,
            borderRadius: 14,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: t.cardEdge,
            padding: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <Label color={t.text} size={15} lineHeight={21} weight={600}>Koko network</Label>
          <Label color={t.textSecondary} size={12.5} lineHeight={18}>
            Use agents, terminals, and projects across all your computers in one sidebar.
          </Label>

          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
            <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: tsNote === 'connected' ? t.green : tsNote === 'checking' ? t.textTertiary : t.warning, flexShrink: 0 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
              <Label color={t.text} size={12.5} lineHeight={17} weight={600}>{tsGuide.title}</Label>
              <Label color={t.textSecondary} size={11.5} lineHeight={16} style={{ whiteSpace: 'normal' }}>
                {peers.length > 0
                  ? `${peers.length} other ${peers.length === 1 ? 'machine' : 'machines'} on tailnet`
                  : tsNote === 'connected'
                    ? 'Ready on this machine. Turn on Koko network below to sync.'
                    : tsGuide.action}
              </Label>
            </div>
          </div>

          <div style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {peers.slice(0, 3).map((peer) => (
              <div key={peer.machine_id} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', height: 40, paddingLeft: 12, paddingRight: 12, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
                <Label color={t.text} size={12.5} lineHeight={17} weight={500} truncate>{peer.name}</Label>
                <Label color={t.green} size={11.5} lineHeight={16} weight={500}>Online</Label>
              </div>
            ))}
          </div>

          <div style={{ height: 1, backgroundColor: t.borderLight }} />
          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={600}>Turn on Koko network</Label>
              <Label color={t.textSecondary} size={11.5} lineHeight={16}>Syncs machines and encrypted env files.</Label>
            </div>
            <Switch
              testId="onboarding-network-toggle"
              aria-label="Turn on Koko network"
              disabled={net.busy === 'enabled' || net.unavailable}
              checked={netOn}
              onCheckedChange={toggleNetwork}
            />
          </div>
        </div>

        {/* Panel 3: Alerts & Setup Recap */}
        <div
          style={{
            flexGrow: 1,
            flexBasis: 0,
            minWidth: 0,
            borderRadius: 14,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: t.cardEdge,
            padding: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <Label color={t.text} size={15} lineHeight={21} weight={600}>Alerts & focus</Label>
          <Label color={t.textSecondary} size={12.5} lineHeight={18}>
            Stay undisturbed while agents work, and hear only when your input is needed.
          </Label>

          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500}>Desktop notifications</Label>
              <Label color={t.textSecondary} size={11.5} lineHeight={16}>Alert when an agent finishes or fails.</Label>
            </div>
            <Switch
              testId="onboarding-notifications"
              aria-label="Desktop notifications"
              checked={settings?.notifications ?? false}
              onCheckedChange={(checked) => void toggleNotifications(checked)}
            />
          </div>

          <div style={{ height: 1, backgroundColor: t.borderLight }} />

          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, opacity: settings?.notifications ? 1 : 0.55 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500}>Only when a thread needs you</Label>
              <Label color={t.textSecondary} size={11.5} lineHeight={16}>Skip finished turns; notify approvals & questions.</Label>
            </div>
            <Switch
              testId="onboarding-notifications-needs-you"
              aria-label="Only when a thread needs you"
              disabled={!(settings?.notifications ?? false)}
              checked={settings?.notifications_needs_you_only ?? false}
              onCheckedChange={(notifications_needs_you_only) => void updateSettings({ notifications_needs_you_only })}
            />
          </div>

          <div style={{ flexGrow: 1 }} />

          {/* Setup recap box */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: 14, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
            <Label color={dark ? KOKO_COLORS.lime : '#526D28'} size={12} lineHeight={16} weight={600}>Your setup at a glance</Label>
            <Label color={t.text} size={11.5} lineHeight={16} truncate>
              {`Agents: ${readyNames.length > 0 ? readyNames.join(', ') : 'Set up later'}`}
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={16} truncate>
              {`Projects: ${importSummary.projects > 0 ? `${importSummary.projects} importing` : 'Start fresh'}${settings?.worktrees_default ? ' · Worktrees on' : ''}`}
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={16} truncate>
              {`Style: ${activeTheme.name} · ${iconLabel} icons`}
            </Label>
          </div>
        </div>
      </div>

      <StepFooter
        backLabel="Look & Feel"
        onBack={() => goFrom('connect', 'style')}
        summary="Change any of these anytime in Settings"
        primaryLabel="Start building"
        primaryTestId="onboarding-done"
        onPrimary={launch}
      />
    </div>
  )
}
