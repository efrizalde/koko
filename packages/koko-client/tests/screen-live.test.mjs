import assert from "node:assert/strict"
import test from "node:test"
import { placeOnScreen, remoteModifiers, screenBox, screenEndCopy, screenVisitEnd, ScreenFeed, ScreenHands, specialKeys } from "../src/screenLive.ts"

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const VIEW = { width: 100, height: 100, quality: "auto", display: null }
const picture = (seq, whole = false) => ({ seq, display: 1, width: 4, height: 4, whole, tiles: [] })
const live = (seq, whole) => ({ state: "live", control: true, ...(seq ? { picture: picture(seq, whole) } : {}) })

/** A feed whose requests are answered by hand. */
function feed() {
  const asked = [], shown = [], frames = [], troubles = []
  const follow = new ScreenFeed({ ...VIEW }, (params) => new Promise((resolve, reject) => asked.push({ params, resolve, reject })), {
    frame: (frame) => frames.push(frame), picture: (got) => shown.push(got.seq), trouble: (error) => troubles.push(error),
  })
  return { follow, asked, shown, frames, troubles }
}

test("the first request is alone and then two are on their way", async () => {
  const { follow, asked, shown } = feed()
  follow.start()
  assert.deepEqual(asked.map(({ params }) => params), [{ after: null, width: 100, height: 100, quality: "auto" }])
  asked[0].resolve(live(1, true))
  await settle()
  assert.deepEqual(asked.slice(1).map(({ params }) => params.after), [1, 1])
  asked[1].resolve(live(2))
  await settle()
  assert.equal(asked.length, 4)
  assert.equal(asked[3].params.after, 2)
  assert.deepEqual(shown, [1, 2])
  follow.stop()
})

test("a device that draws slowly is not asked to take more", async () => {
  const asked = []
  let drawn = () => {}
  let slow = true
  const follow = new ScreenFeed({ ...VIEW }, () => new Promise((resolve) => asked.push(resolve)), {
    frame() {}, picture() {}, trouble() {}, pace: () => slow ? new Promise((resolve) => { drawn = resolve }) : null,
  })
  follow.start()
  asked[0](live(1, true))
  await settle()
  assert.equal(asked.length, 1)
  slow = false
  drawn()
  await settle()
  assert.equal(asked.length, 3)
  follow.stop()
})

test("pictures that overtake each other are shown in order", async () => {
  const { follow, asked, shown } = feed()
  follow.start()
  asked[0].resolve(live(1, true))
  await settle()
  asked[2].resolve(live(3))
  await settle()
  assert.deepEqual(shown, [1])
  asked[1].resolve(live(2))
  await settle()
  assert.deepEqual(shown, [1, 2, 3])
  // An older one that comes late is nothing new.
  asked[3].resolve(live(2))
  await settle()
  assert.deepEqual(shown, [1, 2, 3])
  follow.stop()
})

test("after a failure the whole screen is asked for again and late answers are dropped", async () => {
  const { follow, asked, shown, troubles } = feed()
  follow.start()
  asked[0].resolve(live(1, true))
  await settle()
  asked[1].reject(new Error("offline"))
  await settle()
  asked[2].resolve(live(3))
  await settle(350)
  assert.deepEqual(shown, [1])
  assert.equal(troubles.length, 1)
  assert.equal(asked.length, 4)
  assert.equal(asked[3].params.after, null)
  asked[3].resolve(live(4, true))
  await settle()
  assert.deepEqual(shown, [1, 4])
  assert.equal(troubles.at(-1), null)
  follow.stop()
})

test("waiting for an answer asks one at a time and the end stops asking", async () => {
  const { follow, asked, frames } = feed()
  follow.start()
  asked[0].resolve({ state: "asking", control: true })
  await settle()
  assert.equal(asked.length, 2)
  asked[1].resolve({ ended: "denied", control: false })
  await settle()
  assert.equal(asked.length, 2)
  assert.equal(frames.at(-1).ended, "denied")
})

test("a new size is asked for at once", async () => {
  const { follow, asked } = feed()
  follow.start()
  asked[0].resolve(live(1, true))
  await settle()
  follow.change({ width: 100 })
  assert.equal(asked.length, 3)
  follow.change({ width: 300, display: 2 })
  assert.deepEqual(asked[3].params, { after: 1, width: 300, height: 100, quality: "auto", display: 2 })
  // Back to two once one of the three is answered.
  asked[1].resolve(live(2, true))
  await settle()
  assert.equal(asked.length, 4)
  follow.stop()
  asked[2].resolve(live(3))
  await settle()
  assert.equal(asked.length, 4)
})

test("moves join, clicks keep their place, and a few calls travel at once", async () => {
  const sent = []
  const hands = new ScreenHands((events) => new Promise((resolve) => sent.push({ events, resolve })), () => assert.fail())
  const move = (x) => ({ type: "move", x, y: 0 }), press = { type: "press", x: 1, y: 0 }
  hands.push(press)
  hands.push(move(0.1))
  hands.push(move(0.2))
  assert.equal(sent.length, 1, "a move alone waits a moment")
  hands.push(press)
  assert.deepEqual(sent[1].events, [move(0.2), press])
  hands.push({ type: "wheel", x: 0, y: 0, dx: 0, dy: 1 })
  hands.push({ type: "wheel", x: 0, y: 0, dx: 0, dy: 2 })
  hands.push({ type: "text", text: "a" }, { type: "text", text: "b" })
  assert.equal(sent.length, 3)
  sent[0].resolve()
  await settle()
  assert.deepEqual(sent[3].events, [{ type: "wheel", x: 0, y: 0, dx: 0, dy: 2 }, { type: "text", text: "ab" }])
  hands.stop()
  hands.push(press)
  assert.equal(sent.length, 4)
})

test("nothing typed after a failure is sent, and long text goes in pieces that keep every character", async () => {
  const errors = []
  let fail
  const sent = []
  const hands = new ScreenHands((events) => { sent.push(...events); return new Promise((_, reject) => { fail = reject }) }, (error) => errors.push(error))
  hands.push({ type: "text", text: "a" }); hands.push({ type: "text", text: "b" }); hands.push({ type: "text", text: "c" }); hands.push({ type: "text", text: "d" })
  fail(new Error("gone"))
  await settle()
  assert.equal(errors.length, 1)
  assert.deepEqual(sent.map(({ text }) => text), ["a", "b", "c"])

  const typed = []
  const typing = new ScreenHands(async (events) => { typed.push(...events) }, () => assert.fail())
  const text = "x".repeat(4_095) + "🙂" + "y".repeat(5_000)
  typing.type(text)
  await settle(5)
  assert.equal(typed.map((event) => event.text).join(""), text)
  assert.ok(typed.every((event) => event.text.length <= 4_096 && !/[\uD800-\uDBFF]$/.test(event.text)))
})

test("a picture fits its box and points find their place on it", () => {
  const box = { x: 10, y: 0, width: 200, height: 100 }
  assert.deepEqual(screenBox(box, { width: 400, height: 400 }), { x: 60, y: 0, width: 100, height: 100 })
  assert.deepEqual(screenBox(box, { width: 50, height: 50 }), { x: 85, y: 25, width: 50, height: 50 })
  const screen = screenBox(box, { width: 400, height: 400 })
  assert.deepEqual(placeOnScreen(screen, 110, 50), { x: 0.5, y: 0.5 })
  assert.equal(placeOnScreen(screen, 20, 50), null)
  assert.deepEqual(placeOnScreen(screen, 20, 500, true), { x: 0, y: 1 })
})

test("Command and Control stand for each other between a Mac and another computer", () => {
  assert.deepEqual(remoteModifiers(["meta", "shift"], "mac", "windows"), ["ctrl", "shift"])
  assert.deepEqual(remoteModifiers(["ctrl"], "mac", "linux"), ["ctrl"])
  assert.deepEqual(remoteModifiers(["ctrl"], "other", "macos"), ["meta"])
  assert.deepEqual(remoteModifiers(["meta"], "other", "macos"), ["ctrl"])
  assert.deepEqual(remoteModifiers(["meta"], "mac", "macos"), ["meta"])
  assert.deepEqual(remoteModifiers(["ctrl", "alt"], "other", "windows"), ["ctrl", "alt"])
})

test("every end has its words", () => {
  for (const end of ["left", "stopped", "denied", "unanswered", "lost", "idle", "revoked", "failed"]) {
    const { title, hint } = screenEndCopy(end, "Studio")
    assert.ok(title && hint.endsWith("."), end)
    assert.ok(screenVisitEnd({ ended: end, control: true }))
  }
  assert.equal(screenEndCopy("failed", "Studio", "the display went away").hint, "The display went away.")
  for (const platform of ["macos", "windows", "linux"]) assert.ok(specialKeys(platform).length > 4)
})
