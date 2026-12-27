// What a screen reader hears from the Forward a port bar
// (`PortForwardBar.tsx`). The invalid-port and failure lines land as plain
// labels above the bar, and a landed forward closes the bar, so each result
// speaks here. Opening preview keeps its Working row as the busy source.
// Lines queue by browser session outside the bar: the bar closing, a pane
// leaving before delivery, or switching away cannot lose a result, and two
// panes on one session claim each line once.
export type PortForwardResult =
  | { state: 'invalid'; error: string }
  | { state: 'failed'; error: string }
  | { state: 'ready'; machine: string; port: number }
  | { state: 'blocked'; machine: string; port: number }
  | { state: 'waiting'; machine: string; port: number; error: 'connection_refused' | 'timed_out' }

export function portForwardSpoken(result: PortForwardResult): string {
  if (result.state === 'invalid') return result.error
  if (result.state === 'failed') {
    const error = result.error.trim()
    return /[.!?]$/.test(error) ? error : `${error}.`
  }
  if (result.state === 'ready') return `Port ${result.port} on ${result.machine} is ready.`
  if (result.state === 'blocked') return `Port ${result.port} on ${result.machine} is forwarded, but the page can't be shown in a panel.`
  return result.error === 'timed_out'
    ? `Port ${result.port} on ${result.machine} is forwarded. The server didn't answer.`
    : `Port ${result.port} on ${result.machine} is forwarded. Nothing is answering there yet.`
}

export interface PortForwardLine { id: number; text: string; claimedBy?: string }

const queues = new Map<string, PortForwardLine[]>()
const listeners = new Set<() => void>()
let nextId = 0
let nextAnnouncer = 0

const notify = () => listeners.forEach((listener) => listener())

export const nextPortForwardAnnouncer = () => `port-forward-announcer-${++nextAnnouncer}`

export function subscribePortForwardSpoken(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function portForwardHead(session: string): PortForwardLine | null {
  return queues.get(session)?.[0] ?? null
}

export function offerPortForwardSpoken(session: string, text: string) {
  const queue = queues.get(session) ?? []
  queue.push({ id: ++nextId, text })
  // User-driven attempts only; keep the newest results if a session is left
  // unopened through many forwards.
  if (queue.length > 16) queue.splice(0, queue.length - 16)
  queues.set(session, queue)
  notify()
}

export function claimPortForwardSpoken(session: string, id: number, announcer: string): boolean {
  const queue = queues.get(session)
  const head = queue?.[0]
  if (!queue || !head || head.id !== id || head.claimedBy) return false
  queue[0] = { ...head, claimedBy: announcer }
  notify()
  return true
}

/** The claiming pane left before the line landed: hand it to whoever remains or returns. */
export function releasePortForwardSpoken(session: string, id: number, announcer: string) {
  const queue = queues.get(session)
  const head = queue?.[0]
  if (!queue || !head || head.id !== id || head.claimedBy !== announcer) return
  queue[0] = { id: head.id, text: head.text }
  notify()
}

/** The line landed: drop it so returning panes never repeat it. A stale finish drops nothing. */
export function finishPortForwardSpoken(session: string, id: number, announcer: string) {
  const queue = queues.get(session)
  const head = queue?.[0]
  if (!queue || !head || head.id !== id || head.claimedBy !== announcer) return
  queue.shift()
  if (!queue.length) queues.delete(session)
  notify()
}
