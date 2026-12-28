// Seeing and using another computer's screen, shared by desktop and phone: following the picture, passing on mouse and
// keys, and the words for what became of a connection.
import type {
  ScreenEnd, ScreenFrameParams, ScreenFrameResult, ScreenInput, ScreenModifier, ScreenPicture, ScreenQuality, ScreenVisit,
} from "./types.ts"

/** Requests on their way at once: while one picture travels, the next is already asked for. */
const AT_ONCE = 2
/** After a failed request, longer each time. */
const RESTS_MS = [300, 1_000, 2_500, 5_000]
/** Most events the daemon takes in one call, and most calls on their way at once. */
const MAX_EVENTS = 128
const INPUTS_AT_ONCE = 3
/** Between two calls that carry nothing but where the pointer is. */
const MOVE_GAP_MS = 16
/** Longest text the daemon types at once. */
const MAX_TEXT = 4_096

/** How the viewer wants its pictures. */
export interface ScreenView {
  /** The room for the picture, in device pixels. */
  width: number
  height: number
  quality: ScreenQuality
  /** Without it, the main display. */
  display: number | null
}

/**
 * Follows a computer's screen. Pictures are handed on in order, and every one builds on those before it: after any
 * failure the whole screen is asked for again. Late answers cannot revive a feed that was stopped.
 */
export class ScreenFeed {
  private generation = 0
  private running = false
  private view: ScreenView
  private last: number | null = null
  private open = 0
  private failures = 0
  private timer?: ReturnType<typeof setTimeout>
  /** Pictures that overtook the one before them. */
  private early = new Map<number, ScreenPicture>()
  private request: (params: Omit<ScreenFrameParams, "session_id">) => Promise<ScreenFrameResult>
  private onFrame: (frame: ScreenFrameResult) => void
  private onPicture: (picture: ScreenPicture) => void
  private onTrouble: (error: unknown | null) => void
  private pace?: () => Promise<void> | null

  constructor(
    view: ScreenView,
    request: (params: Omit<ScreenFrameParams, "session_id">) => Promise<ScreenFrameResult>,
    on: {
      /** Everything about the connection but the picture. */
      frame: (frame: ScreenFrameResult) => void
      picture: (picture: ScreenPicture) => void
      /** A request failed and is tried again; null once one works. */
      trouble: (error: unknown | null) => void
      /** Asked before each request: what to wait for when pictures arrive faster than this device draws them. */
      pace?: () => Promise<void> | null
    },
  ) {
    this.view = view
    this.request = request
    this.onFrame = on.frame
    this.onPicture = on.picture
    this.onTrouble = on.trouble
    this.pace = on.pace
  }

  start() {
    if (this.running) return
    this.running = true
    this.restart()
  }

  stop() {
    this.running = false
    this.generation++
    clearTimeout(this.timer)
  }

  /** Another size, display or quality from now on. */
  change(view: Partial<ScreenView>) {
    const next = { ...this.view, ...view }
    if (next.width === this.view.width && next.height === this.view.height && next.quality === this.view.quality && next.display === this.view.display) return
    this.view = next
    // One more request carries the news: those on their way wait for something to change.
    if (this.running && this.last !== null) void this.ask(this.generation)
  }

  /** This device lost the pictures it had: ask for the whole screen again. */
  refresh() {
    if (this.running) this.restart()
  }

  private restart() {
    this.generation++
    clearTimeout(this.timer)
    this.last = null
    this.open = 0
    this.early.clear()
    void this.ask(this.generation)
  }

  private async ask(generation: number) {
    this.open++
    const { display, ...room } = this.view
    try {
      const frame = await this.request({ after: this.last, ...room, ...(display === null ? {} : { display }) })
      if (generation !== this.generation) return
      this.open--
      if (this.failures > 0) {
        this.failures = 0
        this.onTrouble(null)
      }
      if (frame.picture) this.take(frame.picture)
      this.onFrame(frame)
      if (generation !== this.generation) return
      if (frame.ended || !frame.state) {
        this.stop()
        return
      }
      const drawn = this.pace?.()
      if (drawn) {
        await drawn
        if (generation !== this.generation) return
      }
      // Before the first picture one request is enough: a second would ask for the whole screen twice.
      const wanted = this.last === null ? 1 : AT_ONCE
      while (this.open < wanted) void this.ask(generation)
    } catch (error) {
      if (generation !== this.generation) return
      // What the lost answer held is gone, so what came after it cannot be used.
      this.generation++
      const rest = RESTS_MS[Math.min(this.failures, RESTS_MS.length - 1)]!
      this.failures++
      this.onTrouble(error)
      if (this.running) this.timer = setTimeout(() => this.restart(), rest)
    }
  }

  private take(picture: ScreenPicture) {
    if (picture.whole && picture.seq > (this.last ?? 0)) {
      // It needs nothing before it.
      for (const seq of this.early.keys()) if (seq <= picture.seq) this.early.delete(seq)
      this.show(picture)
    } else if (this.last !== null && picture.seq > this.last + 1) {
      this.early.set(picture.seq, picture)
      return
    } else if (this.last !== null && picture.seq === this.last + 1) {
      this.show(picture)
    } else {
      return
    }
    for (let next = this.early.get(this.last! + 1); next; next = this.early.get(this.last! + 1)) {
      this.early.delete(next.seq)
      this.show(next)
    }
  }

  private show(picture: ScreenPicture) {
    this.last = picture.seq
    this.onPicture(picture)
  }
}

/** Joins what a newer event makes needless: only the last of several moves counts, wheel turns and typed text add up. */
function joined(events: ScreenInput[], next: ScreenInput) {
  const last = events.at(-1)
  if (last?.type === "move" && next.type === "move") events[events.length - 1] = next
  else if (last?.type === "wheel" && next.type === "wheel" && String(last.modifiers ?? "") === String(next.modifiers ?? ""))
    events[events.length - 1] = { ...next, dx: last.dx + next.dx, dy: last.dy + next.dy }
  else if (last?.type === "text" && next.type === "text" && last.text.length + next.text.length <= MAX_TEXT)
    events[events.length - 1] = { type: "text", text: last.text + next.text }
  else events.push(next)
}

/** A person's mouse and keys on their way to the computer, in the order they were made. */
export class ScreenHands {
  private waiting: ScreenInput[] = []
  private open = 0
  private sentAt = 0
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private send: (events: ScreenInput[]) => Promise<unknown>
  private onError: (error: unknown) => void

  constructor(send: (events: ScreenInput[]) => Promise<unknown>, onError: (error: unknown) => void) {
    this.send = send
    this.onError = onError
  }

  push(...events: ScreenInput[]) {
    if (this.stopped) return
    for (const event of events) joined(this.waiting, event)
    this.flush()
  }

  /** Type text of any length. */
  type(text: string) {
    for (let at = 0; at < text.length;) {
      let end = Math.min(at + MAX_TEXT, text.length)
      // Not through the middle of a character of two units.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
      this.push({ type: "text", text: text.slice(at, end) })
      at = end
    }
  }

  stop() {
    this.stopped = true
    this.waiting = []
    clearTimeout(this.timer)
  }

  private flush() {
    clearTimeout(this.timer)
    while (this.waiting.length > 0 && this.open < INPUTS_AT_ONCE) {
      const onlyMoves = this.waiting.every((event) => event.type === "move")
      const early = this.sentAt + MOVE_GAP_MS - Date.now()
      if (onlyMoves && early > 0) {
        this.timer = setTimeout(() => this.flush(), early)
        return
      }
      const events = this.waiting.splice(0, MAX_EVENTS)
      this.sentAt = Date.now()
      this.open++
      this.send(events).then(
        () => this.answered(),
        (error: unknown) => {
          // What was typed after a failure could land in the wrong place.
          this.waiting = []
          if (!this.stopped) this.onError(error)
          this.answered()
        },
      )
    }
  }

  private answered() {
    this.open--
    if (!this.stopped) this.flush()
  }
}

export interface ScreenBox {
  x: number
  y: number
  width: number
  height: number
}

/** Where a picture sits in a box, whole and centred, never enlarged past `most` times its size. */
export function screenBox(box: ScreenBox, picture: { width: number; height: number }, most = 1): ScreenBox {
  const scale = Math.min(box.width / Math.max(1, picture.width), box.height / Math.max(1, picture.height), most)
  const width = picture.width * scale, height = picture.height * scale
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height }
}

/** A point as a place on the picture, from 0 to 1 each way. Outside it, null, or the nearest edge while dragging. */
export function placeOnScreen(screen: ScreenBox, x: number, y: number, dragging = false): { x: number; y: number } | null {
  const place = { x: (x - screen.x) / Math.max(1, screen.width), y: (y - screen.y) / Math.max(1, screen.height) }
  if (dragging) return { x: Math.min(1, Math.max(0, place.x)), y: Math.min(1, Math.max(0, place.y)) }
  return place.x >= 0 && place.x <= 1 && place.y >= 0 && place.y <= 1 ? place : null
}

/**
 * The modifiers as the other computer has them. Between a Mac and any other computer, Command and Control stand for each
 * other, so Command C on a Mac copies on Windows and Ctrl C on Windows copies on a Mac.
 */
export function remoteModifiers(modifiers: ScreenModifier[], here: "mac" | "other", there: string): ScreenModifier[] {
  const mac = there === "macos"
  if ((here === "mac") === mac) return modifiers
  const swapped = modifiers.map((modifier): ScreenModifier => {
    if (modifier === "meta") return "ctrl"
    // A Mac's own Control stays Control on a computer that has nothing else for it.
    return modifier === "ctrl" && mac ? "meta" : modifier
  })
  return [...new Set(swapped)]
}

/** Keys and shortcuts this device cannot press for the other computer, because it would take them itself. */
export function specialKeys(platform: string): { label: string; key: string; modifiers?: ScreenModifier[] }[] {
  if (platform === "macos") return [
    { label: "Spotlight", key: "space", modifiers: ["meta"] },
    { label: "App switcher", key: "tab", modifiers: ["meta"] },
    { label: "Mission Control", key: "up", modifiers: ["ctrl"] },
    { label: "Force Quit", key: "escape", modifiers: ["alt", "meta"] },
    { label: "Lock screen", key: "q", modifiers: ["ctrl", "meta"] },
    { label: "Escape", key: "escape" },
    { label: "F6", key: "f6" },
  ]
  if (platform === "windows") return [
    { label: "Start", key: "meta" },
    { label: "Next window", key: "tab", modifiers: ["alt"] },
    { label: "Close window", key: "f4", modifiers: ["alt"] },
    { label: "Task Manager", key: "escape", modifiers: ["ctrl", "shift"] },
    { label: "Show desktop", key: "d", modifiers: ["meta"] },
    { label: "Lock screen", key: "l", modifiers: ["meta"] },
    { label: "Escape", key: "escape" },
    { label: "F6", key: "f6" },
  ]
  return [
    { label: "Super", key: "meta" },
    { label: "Next window", key: "tab", modifiers: ["alt"] },
    { label: "Close window", key: "f4", modifiers: ["alt"] },
    { label: "Terminal", key: "t", modifiers: ["ctrl", "alt"] },
    { label: "Escape", key: "escape" },
    { label: "F6", key: "f6" },
  ]
}

/** What to tell the viewer once a connection has ended: a title and what can be done. */
export function screenEndCopy(end: ScreenEnd, machine: string, problem?: string | null): { title: string; hint: string; again: boolean } {
  switch (end) {
    case "left": return { title: "Disconnected", hint: `You left ${machine}.`, again: true }
    case "stopped": return { title: "Stopped", hint: `Remote control was stopped on ${machine}.`, again: true }
    case "denied": return { title: "Not allowed", hint: `Someone at ${machine} said no.`, again: false }
    case "unanswered": return { title: "No answer", hint: `Nobody at ${machine} answered. Someone has to allow this device in Koko there.`, again: true }
    case "lost": return { title: "Connection lost", hint: `${machine} did not hear from this device for a while.`, again: true }
    case "idle": return { title: "Disconnected", hint: "Nobody used the mouse or keyboard for a long time.", again: true }
    case "revoked": return { title: "No longer allowed", hint: `What this device may do on ${machine} changed.`, again: true }
    case "failed": return { title: "Couldn't show the screen", hint: problem ? sentence(problem) : `Something went wrong on ${machine}.`, again: true }
  }
}

function sentence(text: string): string {
  const upper = text.charAt(0).toUpperCase() + text.slice(1)
  return /[.!?]$/.test(upper) ? upper : `${upper}.`
}

/** How a finished connection ended, for the list on the computer itself. */
export function screenVisitEnd(visit: Pick<ScreenVisit, "ended" | "control">): string {
  switch (visit.ended) {
    case "denied": return "Not allowed"
    case "unanswered": return "Not answered"
    case "failed": return "Failed"
    case "stopped": return visit.control ? "Controlled, stopped here" : "Watched, stopped here"
    default: return visit.control ? "Controlled" : "Watched"
  }
}

/** The question the computer asks before a device connects. `here` names the computer in a sentence ("this Mac"). */
export function screenAsk(name: string, control: boolean, here: string): { title: string; body: string } {
  return control
    ? { title: `Let ${name} control ${here}?`, body: "It sees everything on this screen and can use the mouse and keyboard as if you were doing it, until you stop it." }
    : { title: `Let ${name} watch ${here}?`, body: "It sees everything on this screen until you stop it. It can't click or type." }
}
