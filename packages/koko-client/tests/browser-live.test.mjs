// Following an agent's browser and driving it, shared by desktop and phone.
import assert from "node:assert/strict"
import { test } from "node:test"
import { BrowserFeed, BrowserHands, browserOpen, browserStatusLine, pageBox, pictureEdge, placeOnPage } from "../src/browserLive.ts"

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const view = (rev, more = {}) => ({ rev, tabs: [], driver: "agent", busy: false, stopped: false, width: 1280, height: 800, ...more })

/** A daemon whose answers the test gives one by one. */
function daemon() {
  const asked = []
  return { asked, request: (params) => new Promise((resolve, reject) => asked.push({ params, resolve, reject })) }
}

test("a feed asks once, holds the next request, and tells only what changed", async () => {
  const { asked, request } = daemon()
  const views = [], pictures = []
  const feed = new BrowserFeed(request, (next) => views.push(next?.rev ?? null), (picture) => pictures.push(picture.seq), 1)
  feed.show(true)
  assert.deepEqual(asked[0].params, { after: null, rev: null, edge: 720 })
  asked[0].resolve({ view: view(3), picture: { seq: 9 } })
  await tick()
  assert.deepEqual(asked[1].params, { after: 9, rev: 3, edge: 720, wait_ms: 8000 })
  asked[1].resolve({ view: view(3) })
  await tick()
  assert.deepEqual([views, pictures], [[3], [9]], "an unchanged view is not told twice")
  assert.equal(asked.length, 2, "an empty answer that came at once is not asked again at once")
  await new Promise((resolve) => setTimeout(resolve, 5))
  asked[2].resolve({ view: view(1) })
  await tick()
  assert.deepEqual(views, [3, 1], "a restarted daemon counts from the start")
  asked[3].resolve({})
  await tick()
  assert.deepEqual(views, [3, 1, null], "the browser closed")
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(asked[4].params.rev, null, "and it is looked for again")
  feed.stop()
  asked[4].resolve({ view: view(8) })
  await tick()
  assert.equal(asked.length, 5)
  assert.deepEqual(views, [3, 1, null], "a late answer cannot revive a stopped feed")
})

test("a new size asks at once and the old answer is dropped", async () => {
  const { asked, request } = daemon()
  const pictures = []
  const feed = new BrowserFeed(request, () => {}, (picture) => pictures.push(picture.seq))
  feed.show(true)
  feed.size(1600)
  assert.deepEqual(asked[1].params, { after: null, rev: null, edge: 1600 })
  asked[0].resolve({ view: view(1), picture: { seq: 1 } })
  asked[1].resolve({ view: view(1), picture: { seq: 2 } })
  await tick()
  assert.deepEqual(pictures, [2])
  feed.stop()
})

test("a command's answer is shown before the held request returns", async () => {
  const { asked, request } = daemon()
  const drivers = []
  const feed = new BrowserFeed(request, (next) => drivers.push(next?.driver ?? null), () => {})
  feed.show(true)
  asked[0].resolve({ view: view(1) })
  await tick()
  feed.take({ view: view(4, { driver: "user" }) })
  feed.take({ view: view(2) })
  assert.deepEqual(drivers, ["agent", "user"], "an older answer does not go back")
  feed.stop()
})

test("hands keep the order, join moves and wheel turns, and stop at a failure", async () => {
  const sent = [], errors = []
  let answer
  const hands = new BrowserHands((events) => new Promise((resolve, reject) => { sent.push(events); answer = { resolve, reject } }), (error) => errors.push(error.message))
  const move = (x) => ({ type: "pointer", phase: "move", x, y: 0 })
  hands.push(move(0.1))
  for (const event of [move(0.2), move(0.3), { type: "wheel", x: 0, y: 0, dx: 0, dy: 10 }, { type: "wheel", x: 0, y: 0, dx: 0, dy: 5 }, { type: "text", text: "a" }, { type: "text", text: "b" }, { type: "key", key: "Enter" }]) hands.push(event)
  assert.deepEqual(sent, [[move(0.1)]], "one request at a time")
  answer.resolve()
  await tick()
  assert.deepEqual(sent[1], [move(0.3), { type: "wheel", x: 0, y: 0, dx: 0, dy: 15 }, { type: "text", text: "ab" }, { type: "key", key: "Enter" }])
  hands.push({ type: "text", text: "lost" })
  answer.reject(new Error("offline"))
  await tick()
  assert.deepEqual([sent.length, errors], [2, ["offline"]])
  hands.push({ type: "key", key: "Tab" })
  assert.equal(sent.length, 3, "and it works again after")
})

test("a page is shown whole and a press lands where it points", () => {
  const box = pageBox({ x: 10, y: 20, width: 400, height: 400 }, { width: 1280, height: 800 })
  assert.deepEqual(box, { x: 10, y: 95, width: 400, height: 250 })
  assert.deepEqual(placeOnPage(box, 210, 220), { x: 0.5, y: 0.5 })
  assert.equal(placeOnPage(box, 210, 40), null)
  assert.equal(pageBox({ x: 0, y: 0, width: 4000, height: 4000 }, { width: 390, height: 844 }, 1).height, 844)
  assert.deepEqual([pictureEdge(300), pictureEdge(900), pictureEdge(5000)], [720, 1080, 1600])
})

test("one line says what is going on", () => {
  assert.equal(browserStatusLine(view(1, { action: "Pressed “Go”" }), true), "Pressed “Go”")
  assert.equal(browserStatusLine(view(1), true), "Working")
  assert.equal(browserStatusLine(view(1, { driver: "user" }), true), "You have control. The agent waits.")
  assert.match(browserStatusLine(view(1, { stopped: true, action: "x" }), true), /^Stopped/)
  assert.equal(browserStatusLine(view(1, { hand_over: "Sign in" }), true), "Sign in")
})

test("the user keeps the browser in reach after closing its last tab", () => {
  assert.equal(browserOpen(null), false)
  assert.equal(browserOpen({ tabs: [], driver: "agent" }), false)
  assert.equal(browserOpen({ tabs: [], driver: "user" }), true)
})
