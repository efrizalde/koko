// Settings › Notifications (desktop `SettingsScreen.tsx` `Notifications` and
// `NotificationSettings`): the daemon's agent-notification switch, and access
// to system notifications: macOS for the packaged app, the toast and freedesktop services elsewhere (`native/notifications.ts`).
import { toastProblem } from '../problems/toast.ts'
import { useEffect, useState } from 'react'
import { osBadge } from '../native/badge.ts'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import { setOsBadgeEnabled, useOsBadgeEnabled } from '../shell/osBadge.ts'
import { setSpokenStatusLevel, useSpokenStatusLevel, type SpokenStatusLevel } from '../shell/turnAnnounce.ts'
import { setWindowTitleStatusEnabled, useWindowTitleStatusEnabled } from '../shell/windowTitle.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { toast } from '../shell/toasts.tsx'
import { Row, Section, Select } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { updateSettings, useSettings } from './store.ts'
import { setAutoFollow, setFollowEvent, setQuietHours, useAutoFollow, useFollowEventPrefs, useQuietHours } from '../pulls/follow.ts'
import { FOLLOW_EVENT_KINDS, type FollowEventKind } from '../pulls/followModel.ts'
import { notificationsSpoken } from './notificationsSpoken.ts'
import { InlineSkeleton } from './skeletons.tsx'

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: `${String(hour).padStart(2, '0')}:00` }))
const FOLLOW_EVENT_LABEL: Record<FollowEventKind, string> = {
  checks: 'Check failures',
  verdict: 'Reviews',
  comments: 'Comments',
  conflict: 'Conflicts',
  ready: 'Ready to merge',
  merged: 'Merged',
  closed: 'Closed',
}

export function Notifications() {
  const { settings } = useSettings()
  const badge = useOsBadgeEnabled()
  const autoFollow = useAutoFollow()
  const followEvents = useFollowEventPrefs()
  const quiet = useQuietHours()
  const spoken = useSpokenStatusLevel()
  const titleStatus = useWindowTitleStatusEnabled()
  const [permission, setPermission] = useState<NotificationStatus>('not-determined')
  const [known, setKnown] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => { let active = true; void notifications.status().then(value => { if (active) { setPermission(value); setKnown(true) } }).catch(() => { if (active) { setPermission('unsupported'); setKnown(true) } }); return () => { active = false } }, [])
  const test = async () => {
    setBusy(true)
    try {
      const state = await notifications.requestPermission()
      setPermission(state); setKnown(true)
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
      <Row searchId="window-title-status" title="Status in window title" description="Prefix the window title with Working, Needs approval, or Needs your input, plus the open thread and project. The title shows in taskbars and screen shares."><Switch aria-label="Status in window title" testId="settings-window-title-status" checked={titleStatus} onCheckedChange={setWindowTitleStatusEnabled} /></Row>
      <Row searchId="badge-count" title="Show badge count" description={badgeDescription}><Switch aria-label="Show badge count" testId="settings-badge" disabled={!osBadge.supported} checked={badge} onCheckedChange={setOsBadgeEnabled} /></Row>
    </Section>
    <Section id="terminal-activity" title="Terminal">
      <Row title="Show terminal notifications" description="When a long command finishes or fails, a program exits, or output stops." shared="terminal_notifications"><Switch aria-label="Show terminal notifications" testId="settings-terminal-notifications" checked={settings?.terminal_notifications ?? true} onCheckedChange={(terminal_notifications) => void updateSettings({ terminal_notifications })} /></Row>
    </Section>
    <Section id="pull-requests" title="Pull requests">
      <Row key="auto-follow" searchId="auto-follow-pulls" title="Follow new pull requests" description="Pull requests opened from a thread are followed."><Switch aria-label="Follow new pull requests" testId="settings-auto-follow-pulls" checked={autoFollow} onCheckedChange={setAutoFollow} /></Row>
      <Row key="quiet-hours" searchId="pull-quiet-hours" title="Quiet hours" description={quiet.enabled && quiet.start === quiet.end ? 'Pick different start and end hours.' : 'Followed pull request notices wait until quiet hours end.'}><Switch aria-label="Quiet hours" testId="settings-pull-quiet-hours" checked={quiet.enabled} onCheckedChange={(enabled) => setQuietHours({ ...quiet, enabled })} /></Row>
      {quiet.enabled && <Row key="quiet-from" searchId="pull-quiet-from" title="Quiet from"><Select compact label="Quiet from" testId="settings-pull-quiet-from" value={String(quiet.start)} options={HOUR_OPTIONS} onChange={(value) => setQuietHours({ ...quiet, start: Number(value) })} /></Row>}
      {quiet.enabled && <Row key="quiet-until" searchId="pull-quiet-until" title="Quiet until"><Select compact label="Quiet until" testId="settings-pull-quiet-until" value={String(quiet.end)} options={HOUR_OPTIONS} onChange={(value) => setQuietHours({ ...quiet, end: Number(value) })} /></Row>}
      {FOLLOW_EVENT_KINDS.map((kind) => <Row key={kind} title={FOLLOW_EVENT_LABEL[kind]}><Switch aria-label={FOLLOW_EVENT_LABEL[kind]} testId={`settings-pull-notice-${kind}`} checked={followEvents[kind]} onCheckedChange={(enabled) => setFollowEvent(kind, enabled)} /></Row>)}
    </Section>
    <div role="status" aria-live="polite" aria-label={notificationsSpoken({ known, busy, permission, description })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="system-notifications" title="System notifications"><Row title="Notification access" description={known ? description : <InlineSkeleton width={236} height={13} label="Checking notification permission" />}><Button testId="settings-notification-access" disabled={!known || busy || permission === 'unsupported'} onClick={() => void test()}>{permission === 'granted' ? 'Send test notification' : 'Enable notifications'}</Button></Row></Section>
  </>
}
