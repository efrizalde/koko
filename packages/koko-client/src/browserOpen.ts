// Copy for page rows (`browser_open_requested`): a web page a command in the agent's session tried to open. Desktop and
// mobile word the row the same way; neither opens it until the person presses Open.
import type { BrowserOpenRequest, BrowserOpenResolution } from "./types.ts"

/** "fedora wants to open `dash.cloudflare.com`" on another machine's thread, "A command wants to open …" on this one's. */
export function pageRowTitle(request: Pick<BrowserOpenRequest, "host">, remote: string | null | undefined): string {
  return `${remote || "A command"} wants to open \`${request.host}\``
}

/** The line a settled row keeps. */
export function pageRowDone(request: Pick<BrowserOpenRequest, "host">, resolution: BrowserOpenResolution): string {
  if (resolution.outcome === "dismissed") return `Dismissed \`${request.host}\``
  return resolution.opened_on ? `Opened \`${request.host}\` on ${resolution.opened_on}` : `Opened \`${request.host}\``
}

/** Why the person pastes the address the page ended on: its return to `localhost` on the agent's machine wasn't caught here. */
export function pageCallbackWhy(port: number, here: string, remote: string, busy: boolean): string {
  return busy
    ? `Port ${port} is in use on ${here}, so the page can't come back to ${remote} by itself.`
    : `The page comes back to localhost:${port} on ${remote}, which ${here} can't reach.`
}
