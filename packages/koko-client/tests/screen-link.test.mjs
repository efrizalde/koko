import assert from "node:assert/strict"
import test from "node:test"
import { ScreenLink, screenCaller } from "../src/screenLink.ts"

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const SESSION = { id: "s1", name: "Phone", state: "asking", control: true, started_at: "", yours: true }
const picture = (seq, size = 4, whole = true) => ({ seq, display: 1, width: size, height: size, whole, tiles: [] })
const frame = (more = {}) => ({ state: "live", control: true, ...more })
const failed = (code, message = "no") => Object.assign(new Error(message), { code })

/** A link to a computer whose answers are given by hand. */
function world() {
  const calls = [], shown = []
  const client = { call: (method, params) => new Promise((resolve, reject) => calls.push({ method, params, resolve, reject })) }
  const link = new ScreenLink(client, "Studio", (got) => shown.push(got.seq))
  const of = (method) => calls.filter((call) => call.method === method)
  const live = async (platform = "linux") => {
    link.start()
    of("screen.status").at(-1).resolve({ platform })
    of("screen.start").at(-1).resolve(SESSION)
    await settle()
    of("screen.frame").at(-1).resolve(frame({ picture: picture(1) }))
    await settle()
  }
  return { link, calls, of, shown, live }
}

test("it asks, waits for the answer there and then shows the screen", async () => {
  const { link, of, shown } = world()
  link.look({ width: 800, height: 600 })
  link.start()
  assert.equal(link.state().phase, "connecting")
  of("screen.start")[0].resolve(SESSION)
  await settle()
  assert.equal(link.state().phase, "asking")
  assert.deepEqual(of("screen.frame")[0].params, { session_id: "s1", after: null, width: 800, height: 600, quality: "auto" })
  of("screen.frame")[0].resolve(frame({ picture: picture(1), displays: [{ id: 1 }], pointer: { x: 0, y: 0, shape: "text" } }))
  await settle()
  assert.deepEqual(shown, [1])
  const { phase, size, display, displays, pointer } = link.state()
  assert.deepEqual({ phase, size, display, displays, pointer }, { phase: "live", size: { width: 4, height: 4 }, display: 1, displays: [{ id: 1 }], pointer: { x: 0, y: 0, shape: "text" } })
  link.close()
  assert.deepEqual(of("screen.stop").map((call) => call.params), [{ session_id: "s1" }])
})

test("a refusal says why and can be tried again", async () => {
  const { link, of } = world()
  link.start()
  of("screen.start")[0].reject(failed(-32001, "Remote control is off on Studio."))
  await settle()
  assert.deepEqual(link.state().over, { title: "Can't connect", hint: "Remote control is off on Studio.", again: true })
  link.start()
  assert.equal(link.state().phase, "connecting")
  assert.equal(link.state().over, null)
  assert.equal(of("screen.start").length, 2)
  link.close()
})

test("closing before the other computer answered leaves nothing open there", async () => {
  const { link, of } = world()
  link.start()
  link.close()
  of("screen.start")[0].resolve(SESSION)
  await settle()
  assert.deepEqual(of("screen.stop").map((call) => call.params), [{ session_id: "s1" }])
  assert.equal(of("screen.frame").length, 0)
})

test("the end is told in words, and nothing more is sent", async () => {
  const { link, of, live } = world()
  await live()
  of("screen.frame").at(-1).resolve({ state: null, ended: "stopped", control: false })
  await settle()
  assert.equal(link.state().phase, "ended")
  assert.equal(link.state().over.hint, "Remote control was stopped on Studio.")
  link.act({ type: "key", key: "a" })
  link.type("secret")
  assert.equal(of("screen.input").length, 0)
  link.close()
  // It is already over there.
  assert.equal(of("screen.stop").length, 0)
})

test("a machine that is away when the view opens is said, and its next client is used", async () => {
  let client = () => { throw new Error("Studio is offline.") }
  const link = new ScreenLink(screenCaller(() => client()), "Studio", () => {})
  link.start()
  await new Promise((done) => setTimeout(done))
  assert.deepEqual(link.state().over, { title: "Can't connect", hint: "Studio is offline.", again: true })
  const asked = []
  client = () => ({ call: (method) => { asked.push(method); return new Promise(() => {}) } })
  link.start()
  assert.deepEqual(asked, ["screen.status", "screen.start"])
  link.close()
})

test("a dropped connection is retried, a forgotten session is over", async () => {
  const { link, of, live } = world()
  await live()
  of("screen.frame").at(-1).reject(new Error("Connection closed"))
  await settle()
  assert.equal(link.state().phase, "live")
  assert.equal(link.state().trouble, true)
  await settle(350)
  of("screen.frame").at(-1).reject(failed(-32003))
  await settle()
  assert.equal(link.state().phase, "ended")
  assert.equal(link.state().over.title, "Connection lost")
  link.close()
})

test("mouse and keys go nowhere without control", async () => {
  const { link, of, live } = world()
  await live()
  link.act({ type: "key", key: "a" })
  await settle()
  assert.equal(of("screen.input").length, 1)
  of("screen.frame").at(-1).resolve(frame({ control: false }))
  await settle()
  link.act({ type: "key", key: "b" })
  await link.paste("text")
  assert.equal(await link.copied(), "")
  assert.equal(of("screen.input").length, 1)
  assert.equal(of("screen.clipboard").length, 0)
  link.close()
})

test("pasting sets that computer's clipboard first and uses its own shortcut", async () => {
  for (const [platform, modifier] of [["macos", "meta"], ["windows", "ctrl"]]) {
    const { link, of, live } = world()
    await live(platform)
    const pasted = link.paste("hello")
    assert.deepEqual(of("screen.clipboard")[0].params, { session_id: "s1", text: "hello" })
    assert.equal(of("screen.input").length, 0)
    of("screen.clipboard")[0].resolve({})
    await pasted
    assert.deepEqual(of("screen.input")[0].params.events, [{ type: "key", key: "v", modifiers: [modifier] }])
    link.close()
  }
})

test("a hidden viewer asks for next to nothing and shows none of it", async () => {
  const { link, of, shown, live } = world()
  link.look({ width: 800, height: 600 })
  await live()
  link.hide(true)
  const { width, height, quality } = of("screen.frame").at(-1).params
  assert.deepEqual({ width, height, quality }, { width: 64, height: 64, quality: "light" })
  of("screen.frame").at(-1).resolve(frame({ picture: picture(2, 1) }))
  await settle()
  assert.deepEqual(shown, [1])
  assert.deepEqual(link.state().size, { width: 4, height: 4 })
  link.hide(false)
  assert.equal(of("screen.frame").at(-1).params.width, 800)
  link.close()
})

test("answers without news change nothing for the viewer", async () => {
  const { link, of, live } = world()
  await live()
  let changes = 0
  link.subscribe(() => changes++)
  of("screen.frame").at(-1).resolve(frame({ displays: [], picture: picture(2, 4, false) }))
  await settle()
  assert.equal(changes, 0)
  of("screen.frame").at(-1).resolve(frame({ problem: "that key could not be pressed" }))
  await settle()
  assert.equal(link.state().note, "that key could not be pressed")
  link.close()
})
