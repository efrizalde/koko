// Screenshot fixtures for the visual pair tool (`visual/screens/shell.*`): with
// `KOKO_PREVIEW` set the app raises one piece of chrome by itself once it has settled,
// because headless automation cannot cause a lost connection or fire toasts.
import { set } from '../state.ts'
import { toast } from './toasts.tsx'
import { setSettingsRejection } from './settingsRecovery.ts'

export function startPreview() {
  const name = process.env.KOKO_PREVIEW
  if (!name) return
  setTimeout(() => {
    if (name === 'banner-reconnecting') set({ status: 'reconnecting', statusDetail: 'Connection interrupted' })
    else if (name === 'banner-failed') set({ status: 'failed', statusDetail: 'The token was rejected. Reopen Koko.' })
    else if (name === 'settings-rejected') {
      setSettingsRejection({ binary: 'kokod', root: '/home/me/.koko', diagnosis: { path: '/home/me/.koko/settings.json', status: 'rejected', kind: 'syntax', line: 4, column: 3, reason: 'The settings file is not valid JSON at line 4, column 3: a trailing comma is not allowed in JSON.', detail: 'trailing comma at line 4 column 3' } })
      set({ status: 'failed', statusDetail: 'Settings file rejected' })
    }
    else if (name === 'toasts') {
      toast('Thread is no longer available')
      toast.success('Saved to “Notes”', { action: { label: 'Open', onClick: () => {} } })
      toast.error('Unable to load thread', { description: 'Connection interrupted. Check the environment, then try again.' })
    }
  }, 1500)
}
