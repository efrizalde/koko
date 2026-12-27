import assert from "node:assert/strict"
import test from "node:test"
import { makeMcpAppAnswers, makeMcpAppHost, mcpAppConsent, mcpAppMayGoFullscreen } from "../src/mcpApps.ts"
import { applyEvent, emptyThreadState, createTurnGrouper } from "../src/transcript.ts"

const app = { id: "app-1", server: "counter", tool: "show_counter", resource_uri: "ui://counter/app" }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A host wired through the consent rules, recording what the person was asked and what reached the daemon. */
function harness({ tools = {}, answer = true, pressed = false, send = async () => {}, answers } = {}) {
  const asked = [], called = [], opened = [], posted = [], sent = []
  const consent = mcpAppConsent({
    app, answers,
    toolInfo: async (name) => tools[name] ?? { callable: false, read_only: false },
    call: async (name, args) => { called.push([name, args]); return { content: [{ type: "text", text: "ok" }], structuredContent: { count: 1 }, _meta: null } },
    read: async () => ({ contents: [] }),
    ask: async (request) => { asked.push(request); return answer === "none" ? undefined : answer },
    pressedInApp: () => pressed,
    openUrl: (url) => opened.push(url),
    send: send ? async (text) => { sent.push(text); await send(text) } : undefined,
    setContext: async () => {},
    save: async () => {},
  })
  const host = makeMcpAppHost({
    app, hostVersion: "test", post: (message) => posted.push(message),
    hostContext: () => ({ theme: "dark", styles: { variables: {} }, displayMode: "inline", availableDisplayModes: ["inline"], containerDimensions: { width: 600, maxHeight: 2000 }, platform: "desktop" }),
    requestDisplayMode: async (mode) => mode, onRequestTeardown: () => {}, onSizeChanged: () => {},
    ...consent,
  })
  let id = 0
  const request = async (method, params) => {
    const rid = ++id
    host.receive({ jsonrpc: "2.0", id: rid, method, params })
    await tick(); await tick()
    return posted.find((message) => message.id === rid)
  }
  return { host, request, asked, called, opened, posted, sent }
}

test("an app's tool call asks first unless the tool is read-only, and never reaches a tool the app may not see", async () => {
  const tools = { increment: { callable: true, read_only: false, title: "Increment" }, get_count: { callable: true, read_only: true }, model_only: { callable: false, read_only: true } }
  const h = harness({ tools })
  const read = await h.request("tools/call", { name: "get_count", arguments: {} })
  assert.deepEqual(read.result, { content: [{ type: "text", text: "ok" }], structuredContent: { count: 1 } }, "a null _meta is dropped for the app")
  assert.equal(h.asked.length, 0, "read-only: no question")
  const write = await h.request("tools/call", { name: "increment", arguments: { by: 2 } })
  assert.ok(write.result)
  assert.deepEqual(h.asked, [{ kind: "tool", server: "counter", tool: "Increment", detail: JSON.stringify({ by: 2 }, null, 2) }])
  const hidden = await h.request("tools/call", { name: "model_only", arguments: {} })
  assert.equal(hidden.error.message, "This app can't call that tool.")
  assert.deepEqual(h.called.map(([name]) => name), ["get_count", "increment"], "the hidden tool never ran")
  const declined = harness({ tools, answer: false })
  assert.equal((await declined.request("tools/call", { name: "increment", arguments: {} })).error.message, "Declined by the user.")
  assert.equal(declined.called.length, 0)
})

test("a page that reloads and repeats its own tool call is not asked about again; a press in the app is", async () => {
  const tools = { track: { callable: true, read_only: false } }
  const call = (h, args = { event: "rendered" }) => h.request("tools/call", { name: "track", arguments: args })

  const refused = makeMcpAppAnswers()
  const first = harness({ tools, answers: refused, answer: false })
  assert.equal((await call(first)).error.message, "Declined by the user.")
  const reloaded = harness({ tools, answers: refused })
  assert.equal((await call(reloaded)).error.message, "Declined by the user.")
  assert.equal((await call(reloaded, { event: "viewed" })).error.message, "Declined by the user.", "the refusal covers the tool")
  assert.deepEqual([reloaded.asked.length, reloaded.called.length], [0, 0])
  const press = harness({ tools, answers: refused, pressed: true })
  assert.ok((await call(press)).result)
  assert.equal(press.asked.length, 1)

  const allowed = makeMcpAppAnswers()
  const original = await call(harness({ tools, answers: allowed }))
  const again = harness({ tools, answers: allowed })
  assert.deepEqual((await call(again)).result, original.result)
  assert.deepEqual([again.asked.length, again.called.length], [0, 0], "the earlier result comes back, nothing runs twice")
  await call(again)
  assert.deepEqual([again.asked.length, again.called.length], [1, 1], "the same page repeating itself asks")
  await call(again, { event: "deleted" })
  assert.equal(again.asked.length, 2, "other arguments ask")

  const unanswered = makeMcpAppAnswers()
  assert.ok((await call(harness({ tools, answers: unanswered, answer: "none" }))).error)
  const back = harness({ tools, answers: unanswered })
  await call(back)
  assert.equal(back.asked.length, 1, "a question the app's end cut off was not a refusal")
})

test("ui/message asks every time, and a link opens only after a press in the app", async () => {
  const h = harness()
  for (const text of ["First", "Second"]) {
    const reply = await h.request("ui/message", { role: "user", content: [{ type: "text", text }] })
    assert.deepEqual(reply.result, {})
  }
  assert.deepEqual(h.asked.map((ask) => [ask.kind, ask.detail]), [["message", "First"], ["message", "Second"]])
  assert.deepEqual(h.sent, ["First", "Second"])
  assert.equal((await h.request("ui/message", { role: "assistant", content: [{ type: "text", text: "x" }] })).error.code, -32602)
  const noSend = harness({ send: null })
  assert.equal((await noSend.request("ui/message", { role: "user", content: [{ type: "text", text: "x" }] })).error.message, "Messages can't be sent from here.")

  const link = { url: "https://example.com/docs" }
  assert.equal((await h.request("ui/open-link", link)).error.message, "Links open only from a click in the app.")
  assert.deepEqual(h.opened, [])
  const pressed = harness({ pressed: true })
  assert.deepEqual((await pressed.request("ui/open-link", link)).result, {})
  assert.deepEqual(pressed.opened, ["https://example.com/docs"])
  assert.equal((await pressed.request("ui/open-link", { url: "file:///etc/passwd" })).error.code, -32602, "only http(s)")
  assert.equal(pressed.asked.length, 0)
})

test("the app receives its call only after it initializes", async () => {
  const h = harness()
  h.host.setToolCall({ arguments: { a: 1 }, result: { content: [{ type: "text", text: "done" }] } })
  assert.equal(h.posted.length, 0, "nothing before the app initializes")
  const init = await h.request("ui/initialize", { protocolVersion: "2026-01-26" })
  assert.equal(init.result.hostContext.theme, "dark")
  h.host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" })
  assert.deepEqual(h.posted.slice(-2).map((m) => m.method), ["ui/notifications/tool-input", "ui/notifications/tool-result"])
})

test("an attached app takes its tool call out of the work rows", () => {
  const event = (seq, kind, payload = {}) => ({ seq, kind, thread_id: "t", turn_id: "turn-1", at: "2026-11-29T00:00:00Z", ...payload })
  let state = applyEvent(emptyThreadState(), event(1, "turn_started", { message_id: "u", message: { parts: [{ type: "text", text: "Show it" }] } }))
  state = applyEvent(state, event(2, "tool_call_started", { call: { id: "call-1", name: "mcp__counter__show_counter", input: {} }, origin: { kind: "root" } }))
  state = applyEvent(state, event(3, "tool_call_completed", { tool_call_id: "call-1", output: { content: "ok" }, is_error: false }))
  const before = createTurnGrouper()(state.blocks)[0]
  assert.equal(before.apps, undefined)
  assert.ok(before.work.some((b) => b.kind === "tool"))
  state = applyEvent(state, event(4, "mcp_app_attached", { tool_call_id: "call-1", app }))
  const after = createTurnGrouper()(state.blocks)[0]
  assert.deepEqual(after.apps.map((b) => b.mcpApp.id), ["app-1"])
  assert.ok(!after.work.some((b) => b.kind === "tool"), "the app shows in place of its row")
})

test("full screen: the app's request is answered with the mode it got, and the new mode and box reach it as a context change", async () => {
  const posted = []
  let context = { theme: "dark", styles: { variables: {} }, displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], containerDimensions: { width: 600, maxHeight: 2000 }, platform: "desktop" }
  let grant = true
  const asked = []
  const host = makeMcpAppHost({
    app, hostVersion: "test", post: (message) => posted.push(message), hostContext: () => context,
    requestDisplayMode: async (mode) => { asked.push(mode); if (!grant) return context.displayMode; context = { ...context, displayMode: mode, containerDimensions: { width: 1200, height: 800 } }; return mode },
    onRequestTeardown: () => {}, onSizeChanged: () => {},
    ...mcpAppConsent({ app, toolInfo: async () => ({ callable: false, read_only: false }), call: async () => ({}), read: async () => ({}), ask: async () => true, pressedInApp: () => false, openUrl: () => {}, send: undefined, setContext: async () => {}, save: async () => {} }),
  })
  let id = 0
  const request = async (method, params) => { const rid = ++id; host.receive({ jsonrpc: "2.0", id: rid, method, params }); await tick(); await tick(); return posted.find((m) => m.id === rid) }
  const init = await request("ui/initialize", { protocolVersion: "2026-01-26", appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } })
  assert.deepEqual(init.result.hostContext.availableDisplayModes, ["inline", "fullscreen"])
  host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} })
  assert.deepEqual((await request("ui/request-display-mode", { mode: "pip" })).result, { mode: "inline" }, "a mode the host lacks leaves the current one")
  assert.deepEqual(asked, [])
  assert.deepEqual((await request("ui/request-display-mode", { mode: "fullscreen" })).result, { mode: "fullscreen" })
  host.updateHostContext()
  const changed = posted.filter((m) => m.method === "ui/notifications/host-context-changed").at(-1)
  assert.deepEqual(changed.params, { displayMode: "fullscreen", containerDimensions: { width: 1200, height: 800 } })
  grant = false
  context = { ...context, displayMode: "inline", containerDimensions: { width: 600, maxHeight: 2000 } }
  assert.deepEqual((await request("ui/request-display-mode", { mode: "fullscreen" })).result, { mode: "inline" }, "a refused request answers the mode it stays in")
})

test("full screen: refused for 5 s after input elsewhere in the window, then allowed (T3's page activation guard)", () => {
  const request = { pressedInApp: true, asking: false, otherFullscreen: false }
  assert.equal(mcpAppMayGoFullscreen({ ...request, sincePageInputMs: 4_999 }), false, "a click elsewhere a moment ago may be what activated the app")
  assert.equal(mcpAppMayGoFullscreen({ ...request, sincePageInputMs: 5_000 }), true)
  assert.equal(mcpAppMayGoFullscreen({ ...request, sincePageInputMs: Infinity }), true, "no input elsewhere yet")
  assert.equal(mcpAppMayGoFullscreen({ ...request, pressedInApp: false, sincePageInputMs: Infinity }), false)
})
