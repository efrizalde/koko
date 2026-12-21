// Settings › Notifications (desktop `SettingsScreen.tsx` `Notifications` and
// `NotificationSettings`): the daemon's agent-notification switch, and access
// to system notifications: macOS for the packaged app, the toast and freedesktop services elsewhere (`native/notifications.ts`).
import { toastProblem } from '../problems/toast.ts'
import { useEffect, useState } from 'react'
import { osBadge } from '../native/badge.ts'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import { setOsBadgeEnabled, useOsBadgeEnabled } from '../shell/osBadge.ts'
import { setSpokenStatusLevel, useSpokenStatusLevel, type SpokenStatusLevel } from '../shell/turnAnnounce.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { toast } from '../shell/toasts.tsx'
import { Row, Section } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { updateSettings, useSettings } from './store.ts'
import { setAutoFollow, useAutoFollow } from '../pulls/follow.ts'

export function Notifications() {
  const { settings } = useSettings()
  const badge = useOsBadgeEnabled()
  const autoFollow = useAutoFollow()
  const spoken = useSpokenStatusLevel()
  const [permission, setPermission] = useState<NotificationStatus>('not-determined')
  const [busy, setBusy] = useState(false)
  useEffect(() => { let active = true; void notifications.status().then(value => { if (active) setPermission(value) }).catch(() => { if (active) setPermission('unsupported') }); return () => { active = false } }, [])
  const test = async () => {
    setBusy(true)
    try {
      const state = await notifications.requestPermission()
      setPermission(state)
      if (state === 'granted' && !await notifications.post({ id: `settings-test-${Date.now()}`, title: 'Koko', body: "Notifications are ready. You'll hear when an agent needs you." })) throw Error('Check notification access in system settings and try again.')
    } catch (e) { toastProblem(e, { action: 'send the notification' }) }
    finally { setBusy(false) }
  }
  const description = permission === 'granted' ? 'System alerts appear when Koko is in the background.' : permission === 'denied' ? 'Allow Koko notifications in system settings, then try again.' : permission === 'unsupported' ? "System notifications aren't available in this environment. In-app alerts still work." : 'Enable access to receive alerts outside Koko.'
  const badgeDescription = !osBadge.supported
    ? 'Not available on this platform yet. The attention list in the sidebar still shows what needs you.'
    : process.platform === 'darwin'
      ? 'Dock count of threads waiting, failed, or unseen.'
      : 'Counts threads that need you, where desktops show it.'
  const spokenDescription = spoken === 'off' ? 'Nothing is spoken to a screen reader.'
    : spoken === 'status' ? 'A screen reader hears started, needs approval or input, finished, and failed, including background threads.'
    : spoken === 'messages' ? 'Status, plus agent messages as they complete. The final reply is not read.'
    : 'Status and messages, plus the current step.'
  return <>
    <Section id="agent-activity" title="Agent activity">
      <Row searchId="agent-notifications" title="Show agent notifications" description="When work finishes, fails, or needs your input." shared="notifications"><Switch aria-label="Show agent notifications" testId="settings-notifications" checked={settings?.notifications ?? false} onCheckedChange={(notifications) => void updateSettings({ notifications })} /></Row>
      <Row searchId="notifications-needs-you" title="Only when a thread needs you" description="Skip finished turns. Approvals, questions, and failures still alert." shared="notifications_needs_you_only" dimmed={!(settings?.notifications ?? false)}><Switch aria-label="Only when a thread needs you" testId="settings-notifications-needs-you" disabled={!(settings?.notifications ?? false)} checked={settings?.notifications_needs_you_only ?? false} onCheckedChange={(notifications_needs_you_only) => void updateSettings({ notifications_needs_you_only })} /></Row>
      <Row searchId="spoken-status" title="Spoken status" description={spokenDescription}><Segmented testId="settings-spoken-status" aria-label="Spoken status" options={[{ value: 'off', label: 'Off' }, { value: 'status', label: 'Status' }, { value: 'messages', label: 'Messages' }, { value: 'everything', label: 'Everything' }]} value={spoken} onChange={(value) => setSpokenStatusLevel(value as SpokenStatusLevel)} /></Row>
      <Row searchId="badge-count" title="Show badge count" description={badgeDescription}><Switch aria-label="Show badge count" testId="settings-badge" disabled={!osBadge.supported} checked={badge} onCheckedChange={setOsBadgeEnabled} /></Row>
    </Section>
    <Section id="terminal-activity" title="Terminal">
      <Row title="Show terminal notifications" description="When a long command finishes or fails, a program exits, or output stops." shared="terminal_notifications"><Switch aria-label="Show terminal notifications" testId="settings-terminal-notifications" checked={settings?.terminal_notifications ?? true} onCheckedChange={(terminal_notifications) => void updateSettings({ terminal_notifications })} /></Row>
    </Section>
    <Section id="pull-requests" title="Pull requests">
      <Row searchId="auto-follow-pulls" title="Follow new pull requests" description="Pull requests opened from a thread are followed for check, review, conflict, and merge updates."><Switch aria-label="Follow new pull requests" testId="settings-auto-follow-pulls" checked={autoFollow} onCheckedChange={setAutoFollow} /></Row>
    </Section>
    <Section id="system-notifications" title="System notifications"><Row title="Notification access" description={description}><Button testId="settings-notification-access" disabled={busy || permission === 'unsupported'} onClick={() => void test()}>{permission === 'granted' ? 'Send test notification' : 'Enable notifications'}</Button></Row></Section>
  </>
}
