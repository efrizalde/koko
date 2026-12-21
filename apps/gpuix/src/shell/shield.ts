// Which connection states freeze the window, and with which card (`Connection.tsx` `ConnectionShield`).

export type ShieldState = { block: boolean; card: 'reconnecting' | 'failed' | null }

/**
 * Whether the window is frozen for the connection, and which card it shows. Once the workspace has loaded, a lost
 * connection (reconnecting, or a Reconnect in flight) and a failed one freeze the whole window behind one card: every
 * page, menu and dialog reads the daemon, so a click in the meantime only opens a page that cannot load. Before the
 * first load the Welcome screen already says "Connecting", so the shield only stops clicks, with no card of its own;
 * a failed first connection leaves the Welcome screen's own Reconnect reachable.
 */
export function shieldState(status: string, loaded: boolean): ShieldState {
  if (!loaded) return { block: status === 'connecting' || status === 'reconnecting', card: null }
  if (status === 'failed') return { block: true, card: 'failed' }
  if (status === 'connecting' || status === 'reconnecting') return { block: true, card: 'reconnecting' }
  return { block: false, card: null }
}
