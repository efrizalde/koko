// Settings › Notifications (desktop `SettingsScreen.tsx` `Notifications` and
// `NotificationSettings`): the daemon's agent-notification switch, and access
// to system notifications: macOS for the packaged app, the toast and freedesktop services elsewhere (`native/notifications.ts`).
import { toastProblem } from '../problems/toast.ts'
import { useEffect, useState } from 'react'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import { toast } from '../shell/toasts.tsx'
import { Row, Section } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { updateSettings, useSettings } from './store.ts'

export function Notifications() {
  const { settings } = useSettings()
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
  return <>
    <Section title="Agent activity"><Row title="Show agent notifications" description="When work finishes, fails, or needs your input." shared="notifications"><Switch aria-label="Show agent notifications" testId="settings-notifications" checked={settings?.notifications ?? false} onCheckedChange={(notifications) => void updateSettings({ notifications })} /></Row></Section>
    <Section title="Terminals"><Row title="Notify when a terminal finishes" description="When a program exits, or a long command's output goes quiet. The tab keeps a dot until you look." shared="terminal_notifications"><Switch aria-label="Notify when a terminal finishes" testId="settings-terminal-notifications" checked={settings?.terminal_notifications ?? true} onCheckedChange={(terminal_notifications) => void updateSettings({ terminal_notifications })} /></Row></Section>
    <Section title="System notifications"><Row title="Notification access" description={description}><Button testId="settings-notification-access" disabled={busy || permission === 'unsupported'} onClick={() => void test()}>{permission === 'granted' ? 'Send test notification' : 'Enable notifications'}</Button></Row></Section>
  </>
}
