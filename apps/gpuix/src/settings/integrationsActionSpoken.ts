// What a screen reader hears while an Integrations action runs and when its
// result notice lands. The busy verb is pinned at press, so a catalog refresh
// landing mid-flight cannot rename the action. The notice speaks word for
// word from the same value the page renders. A failure stays silent here,
// the problem line already announces it with its alert role. The search
// count announcer names a different fact.
import type { IntegrationAction } from '../../../../packages/koko-client/src/types.ts'

const BUSY_VERBS: Record<IntegrationAction, string> = {
  install: 'Installing',
  uninstall: 'Uninstalling',
  enable: 'Enabling',
  disable: 'Disabling',
  update: 'Updating',
}

export function integrationsBusyLabel(action: IntegrationAction, name: string): string {
  return `${BUSY_VERBS[action]} ${name}.`
}

export function integrationsActionSpoken(input: { busyLabel: string; notice: string }): string {
  if (input.busyLabel) return input.busyLabel
  const notice = input.notice.trim()
  if (!notice) return ''
  return /[.!?]$/.test(notice) ? notice : `${notice}.`
}
