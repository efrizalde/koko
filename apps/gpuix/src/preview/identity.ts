import type { DockTab } from '../dock/store.ts'

/** Browser sessions own navigation and tickets; only the owning thread may be sent to a daemon. */
export function browserSession(owner: string, tab: DockTab | null) {
  return tab?.startsWith('browser:') ? `${owner}~${tab}` : owner
}
export function browserTab(session: string): `browser:${string}` | null {
  const match = session.match(/~browser:([\w-]+)$/)
  return match ? `browser:${match[1]}` : null
}
export function browserOwner(session: string) {
  return session.replace(/~browser:[\w-]+$/, '')
}
