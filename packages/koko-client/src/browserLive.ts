// The live view of an agent's browser, shared by desktop and phone: following it, and passing on what a person does in it.
import type { BrowserFrameParams, BrowserFrameResult, BrowserInput, BrowserPicture, BrowserView } from "./types.ts"

/** Longest a request is held at the daemon until there is something new. */
const HOLD_MS = 8_000
/** Between looks while the chat has no browser, or after a failed request. */
const REST_MS = 2_000
/** Most events the daemon takes in one call. */
const MAX_EVENTS = 64

/** Longest edges a picture is asked for: a corner view, a panel, a large or dense one. */
const EDGES = [720, 1080, 1600]

/** The picture size to ask for, for a view this many device pixels long. */
export function pictureEdge(pixels: number): number {
  return EDGES.find((edge) => edge >= pixels) ?? EDGES.at(-1)!
}

/**
 * Follows one chat's browser: one request at a time, answered as soon as something changes, none while hidden. Late
 * answers cannot revive a stopped feed, and nothing is kept but the numbers of what was last seen.
 */
export class BrowserFeed {
  private timer?: ReturnType<typeof setTimeout>
  private generation = 0
  private visible = false
  private rev: number | null = null
  private after: number | null = null
  private edge = EDGES[0]!
  private request: (params: Omit<BrowserFrameParams, "thread_id">) => Promise<BrowserFrameResult>
  private onView: (view: BrowserView | null) => void
  private onPicture: (picture: BrowserPicture) => void
  private rest: number

  constructor(
    request: (params: Omit<BrowserFrameParams, "thread_id">) => Promise<BrowserFrameResult>,
    onView: (view: BrowserView | null) => void,
    onPicture: (picture: BrowserPicture) => void,
    rest = REST_MS,
  ) {
    this.request = request
    this.onView = onView
    this.onPicture = onPicture
    this.rest = rest
  }

  /** Follow while someone looks. */
  show(visible: boolean) {
    if (visible === this.visible) return
    this.visible = visible
    this.restart()
  }

  /** Ask for pictures this large from now on. */
  size(edge: number) {
    if (edge === this.edge) return
    this.edge = edge
    // The picture in hand has the old size.
    this.after = null
    if (this.visible) this.restart()
  }

  /** One look without following, to learn whether the chat has a browser. */
  async peek() {
    if (this.visible) return
    const generation = this.generation
    // Words are enough to know, and a look without pictures doesn't count as watching.
    const result = await this.request({ edge: 0 }).catch(() => null)
    if (result && generation === this.generation) this.take(result)
  }

  /** What a command answered: the newest view, ahead of the held request. */
  take(result: BrowserFrameResult) {
    if (!result.view) {
      this.forget()
    } else if (this.rev === null || result.view.rev >= this.rev) {
      this.rev = result.view.rev
      this.onView(result.view)
    }
  }

  stop() {
    this.visible = false
    this.generation++
    clearTimeout(this.timer)
  }

  private forget() {
    this.rev = null
    this.after = null
    this.onView(null)
  }

  private restart() {
    this.generation++
    clearTimeout(this.timer)
    if (this.visible) void this.look(this.generation)
  }

  private async look(generation: number) {
    let wait = 0
    const asked = this.rev
    const began = Date.now()
    try {
      const held = this.rev !== null ? { wait_ms: HOLD_MS } : {}
      const { view, picture } = await this.request({ after: this.after, rev: this.rev, edge: this.edge, ...held })
      if (generation !== this.generation) return
      if (!view) {
        this.forget()
        wait = this.rest
      } else {
        if (picture) {
          this.after = picture.seq
          this.onPicture(picture)
        }
        // A command that answered meanwhile may be ahead of this. Otherwise any other number is news: a daemon that
        // restarted counts from the start again.
        const news = view.rev !== asked && (this.rev === asked || this.rev === null || view.rev >= this.rev)
        if (news) {
          this.rev = view.rev
          this.onView(view)
        }
        // An answer that came at once with nothing in it was not held.
        if (!news && !picture && this.rev === asked && Date.now() - began < 1_000) wait = this.rest
      }
    } catch {
      // The next look finds out whether the machine is back.
      wait = this.rest
    }
    if (generation !== this.generation) return
    if (wait > 0) this.timer = setTimeout(() => void this.look(generation), wait)
    else void this.look(generation)
  }
}

/** Joins what a newer event makes needless: only the last of several moves counts, and wheel turns add up. */
function joined(events: BrowserInput[], next: BrowserInput): BrowserInput[] {
  const last = events.at(-1)
  if (last?.type === "pointer" && next.type === "pointer" && last.phase === "move" && next.phase === "move") return [...events.slice(0, -1), next]
  if (last?.type === "wheel" && next.type === "wheel") return [...events.slice(0, -1), { ...next, dx: last.dx + next.dx, dy: last.dy + next.dy }]
  if (last?.type === "text" && next.type === "text") return [...events.slice(0, -1), { type: "text", text: last.text + next.text }]
  return [...events, next]
}

/** A person's mouse and keys on their way to the page: in order, one request at a time. */
export class BrowserHands {
  private waiting: BrowserInput[] = []
  private sending = false
  private send: (events: BrowserInput[]) => Promise<unknown>
  private onError: (error: unknown) => void

  constructor(send: (events: BrowserInput[]) => Promise<unknown>, onError: (error: unknown) => void) {
    this.send = send
    this.onError = onError
  }

  push(event: BrowserInput) {
    this.waiting = joined(this.waiting, event)
    if (!this.sending) void this.flush()
  }

  private async flush() {
    this.sending = true
    while (this.waiting.length > 0) {
      const events = this.waiting.slice(0, MAX_EVENTS)
      this.waiting = this.waiting.slice(MAX_EVENTS)
      try {
        await this.send(events)
      } catch (error) {
        // What was typed after a failure would land in the wrong place.
        this.waiting = []
        this.onError(error)
      }
    }
    this.sending = false
  }
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** Where a page of `width` by `height` sits in a box, whole and centred, never enlarged past `most` times its size. */
export function pageBox(box: Box, page: { width: number; height: number }, most = Infinity): Box {
  const scale = Math.min(box.width / Math.max(1, page.width), box.height / Math.max(1, page.height), most)
  const width = page.width * scale
  const height = page.height * scale
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height }
}

/** A point on the screen as a place on the page, from 0 to 1 each way; null outside it. */
export function placeOnPage(page: Box, x: number, y: number): { x: number; y: number } | null {
  const place = { x: (x - page.x) / Math.max(1, page.width), y: (y - page.y) / Math.max(1, page.height) }
  return place.x >= 0 && place.x <= 1 && place.y >= 0 && place.y <= 1 ? place : null
}

/** Whether there is a browser to show: a page is open, or the user has control and can open one or hand it back. */
export function browserOpen(view: Pick<BrowserView, "tabs" | "driver"> | null): boolean {
  return !!view && (view.tabs.length > 0 || view.driver === "user")
}

/** What the live view says is going on, in one line. */
export function browserStatusLine(view: Pick<BrowserView, "driver" | "busy" | "stopped" | "hand_over" | "action">, working: boolean): string {
  if (view.driver === "user") return view.hand_over ? view.hand_over : "You have control. The agent waits."
  if (view.stopped) return "Stopped. The agent can use the browser again after your next message."
  if (view.hand_over) return view.hand_over
  return view.action ?? (working ? "Working" : "Done")
}
