// One connection to another computer's screen, from asking for it to its end, shared by desktop and phone. It holds
// everything a viewer shows but the picture itself, which goes straight to whoever draws it.
import { screenEndCopy, ScreenFeed, ScreenHands, type ScreenView } from "./screenLive.ts"
import type {
  Methods, ScreenDisplay, ScreenEnd, ScreenFrameResult, ScreenInput, ScreenPicture, ScreenPointer,
} from "./types.ts"

type ScreenMethod = Extract<keyof Methods, `screen.${string}`>
export interface ScreenCaller {
  call<M extends ScreenMethod>(method: M, params: Methods[M][0]): Promise<Methods[M][1]>
}

/** The machine's client as it is at each call: it can be away when the view opens, and another one after it was. */
export const screenCaller = (client: () => ScreenCaller): ScreenCaller => ({ call: async (method, params) => client().call(method, params) })

/** The daemon no longer knows the connection: it restarted, or the connection ended long ago. */
const NOT_FOUND = -32003
/** How long a problem with a key or a click stays on screen. */
const NOTE_MS = 5_000
/** Hidden viewers ask for next to nothing, only so the computer knows they are still there. */
const HIDDEN_ROOM = 64

export interface ScreenLinkState {
  phase: "connecting" | "asking" | "live" | "ended"
  /** This device may use the mouse and keyboard. */
  control: boolean
  /** `macos`, `windows` or `linux`; empty until known. */
  platform: string
  displays: ScreenDisplay[]
  /** The display the last picture shows. */
  display: number | null
  /** Pixels of the last picture; null until there is one. */
  size: { width: number; height: number } | null
  pointer: ScreenPointer | null
  /** The computer shows its lock or permission screen, which Koko can't see. */
  covered: boolean
  /** Pictures stopped coming and are asked for again. */
  trouble: boolean
  /** What went wrong with a key, a click or the picture, for a line on screen. */
  note: string | null
  /** With `ended`: what became of it, and what can be done. */
  over: { title: string; hint: string; again: boolean } | null
}

const START: ScreenLinkState = {
  phase: "connecting", control: false, platform: "", displays: [], display: null, size: null, pointer: null,
  covered: false, trouble: false, note: null, over: null,
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
/** Why the other computer refused, in its own words. */
const saidThere = (error: unknown) => {
  const { title, hint } = (error as { data?: { problem?: { title?: string; hint?: string } } } | null)?.data?.problem ?? {}
  return title && hint ? { title, hint } : null
}
const wordsOf = (error: unknown) => error instanceof Error && error.message ? error.message : String(error)

export class ScreenLink {
  private now = START
  private listeners = new Set<() => void>()
  private session: string | null = null
  private feed: ScreenFeed | null = null
  private hands: ScreenHands | null = null
  /** One more for each try, so answers to an earlier one count for nothing. */
  private attempt = 0
  private noteTimer?: ReturnType<typeof setTimeout>
  private view: ScreenView = { width: 1, height: 1, quality: "auto", display: null }
  private hidden = false
  private client: ScreenCaller
  private machine: string
  private onPicture: (picture: ScreenPicture) => void
  private describe: (error: unknown) => { title: string; hint: string }
  /** What the next request waits for when this device draws slower than pictures arrive. */
  pace?: () => Promise<void> | null

  constructor(client: ScreenCaller, machine: string, onPicture: (picture: ScreenPicture) => void, describe?: (error: unknown) => { title: string; hint: string }) {
    this.client = client
    this.machine = machine
    this.onPicture = onPicture
    this.describe = describe ?? ((error) => ({ title: "Can't connect", hint: wordsOf(error) }))
  }

  readonly state = () => this.now
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Ask for the screen, or ask again after the end. */
  start() {
    const attempt = ++this.attempt
    this.drop()
    this.set({ ...START, platform: this.now.platform })
    void this.client.call("screen.status", {}).then((status) => {
      if (attempt === this.attempt) this.set({ platform: status.platform })
    }, () => {})
    void this.client.call("screen.start", {}).then((session) => {
      // Closed or tried again while this was on its way: nobody is left to use it.
      if (attempt !== this.attempt) return void this.leave(session.id)
      this.session = session.id
      this.set({ phase: session.state, control: session.control })
      this.hands = new ScreenHands(
        (events) => this.client.call("screen.input", { session_id: session.id, events }),
        (error) => { if (attempt === this.attempt && codeOf(error) !== NOT_FOUND) this.say(wordsOf(error)) },
      )
      this.feed = new ScreenFeed(this.asked(), (params) => this.client.call("screen.frame", { session_id: session.id, ...params }), {
        frame: (frame) => this.take(frame),
        picture: (picture) => this.show(picture),
        pace: () => this.pace?.() ?? null,
        trouble: (error) => {
          if (error !== null && codeOf(error) === NOT_FOUND) this.end("lost")
          else this.set({ trouble: error !== null })
        },
      })
      this.feed.start()
    }, (error: unknown) => {
      if (attempt === this.attempt) this.set({ phase: "ended", over: { ...(saidThere(error) ?? this.describe(error)), again: true } })
    })
  }

  /** Leave. The other computer's notice goes away at once. */
  close() {
    this.attempt++
    const session = this.session
    this.drop()
    if (session) this.leave(session)
  }

  /** The room for the picture, its quality, or which display. */
  look(view: Partial<ScreenView>) {
    this.view = { ...this.view, ...view }
    this.feed?.change(this.asked())
  }

  /** The pictures shown so far are gone: ask for the whole screen again. */
  refresh() {
    this.feed?.refresh()
  }

  /** While nobody can see the picture, only the least is sent. */
  hide(hidden: boolean) {
    this.hidden = hidden
    this.feed?.change(this.asked())
  }

  act(...events: ScreenInput[]) {
    if (this.now.phase === "live" && this.now.control) this.hands?.push(...events)
  }

  type(text: string) {
    if (this.now.phase === "live" && this.now.control) this.hands?.type(text)
  }

  /** Put text on that computer's clipboard and paste it where its cursor is. */
  async paste(text: string): Promise<void> {
    if (!this.session || !this.now.control) return
    await this.client.call("screen.clipboard", { session_id: this.session, text })
    this.act({ type: "key", key: "v", modifiers: [this.now.platform === "macos" ? "meta" : "ctrl"] })
  }

  /** The text on that computer's clipboard. */
  async copied(): Promise<string> {
    if (!this.session || !this.now.control) return ""
    return (await this.client.call("screen.clipboard", { session_id: this.session })).text ?? ""
  }

  say(note: string) {
    clearTimeout(this.noteTimer)
    this.set({ note })
    this.noteTimer = setTimeout(() => this.set({ note: null }), NOTE_MS)
  }

  private asked(): ScreenView {
    return this.hidden ? { ...this.view, width: HIDDEN_ROOM, height: HIDDEN_ROOM, quality: "light" } : this.view
  }

  private take(frame: ScreenFrameResult) {
    if (frame.ended || !frame.state) return this.end(frame.ended ?? "lost", frame.problem)
    if (frame.problem) this.say(frame.problem)
    this.set({
      phase: frame.state,
      control: frame.control,
      covered: !!frame.covered,
      ...(frame.displays?.length ? { displays: frame.displays } : {}),
      ...(frame.pointer ? { pointer: frame.pointer } : {}),
    })
  }

  private show(picture: ScreenPicture) {
    const { size, display } = this.now
    // A hidden viewer's tiny picture would only have to be thrown away.
    if (this.hidden && !(picture.width === size?.width && picture.height === size.height)) return
    if (picture.width !== size?.width || picture.height !== size.height || picture.display !== display)
      this.set({ size: { width: picture.width, height: picture.height }, display: picture.display })
    this.onPicture(picture)
  }

  private end(end: ScreenEnd, problem?: string | null) {
    this.drop()
    this.set({ phase: "ended", control: false, trouble: false, note: null, over: screenEndCopy(end, this.machine, problem) })
  }

  private leave(session: string) {
    void this.client.call("screen.stop", { session_id: session }).catch(() => {})
  }

  private drop() {
    this.feed?.stop()
    this.hands?.stop()
    this.feed = null
    this.hands = null
    this.session = null
    clearTimeout(this.noteTimer)
  }

  private set(next: Partial<ScreenLinkState>) {
    const changed = (Object.keys(next) as (keyof ScreenLinkState)[]).some((key) => !same(this.now[key], next[key]))
    if (!changed) return
    this.now = { ...this.now, ...next }
    for (const listener of this.listeners) listener()
  }
}

/** Small plain values only: a quiet screen must not redraw the viewer on every answer. */
const same = (a: unknown, b: unknown) => a === b || (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b))
