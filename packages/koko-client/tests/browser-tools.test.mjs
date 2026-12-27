// What Koko's own browser tools and their consent cards say, on phone and desktop alike.
import assert from "node:assert/strict"
import { test } from "node:test"
import { browserConsent, browserConsentCopy, browserTool, browserToolLabel, shortAddress, siteEntry, usedBrowser } from "../src/browserTools.ts"
import { toolLine, toolSummaryPhrases, toolVisualKind } from "../src/toolActivity.ts"
import { BROWSER_MENTION_PATH, parseKokoMention } from "../src/userInput.ts"

const call = (tool, input = {}) => ({ id: "c", name: `mcp__koko__koko_browser_${tool}`, input })
const result = (text) => ({ content: [{ type: "text", text }] })

test("the browser tools are known under any namespace", () => {
  assert.equal(browserTool("koko_browser_open"), "open")
  assert.equal(browserTool("mcp:koko/koko_browser_script"), "script")
  assert.equal(browserTool("mcp__playwright__browser_open"), null)
})

test("opening says where", () => {
  assert.equal(browserToolLabel(call("open", { url: "https://www.example.com/docs/?q=1" }), null, true), "Opened example.com/docs")
  assert.equal(browserToolLabel(call("open", { url: "localhost:3000" }), null, false), "Opening localhost:3000")
  assert.equal(browserToolLabel(call("open", { file: "out/report.html" }), null, true), "Opened report.html")
  assert.equal(browserToolLabel(call("open", { url: "example.com" }), null, true, true), "Failed to open example.com")
  assert.equal(browserToolLabel(call("open", { hand_over: "Sign in" }), null, false), "Waiting for you in the browser")
  assert.equal(browserToolLabel(call("open", { go: "back" }), null, true), "Went back")
  assert.ok(shortAddress(`https://example.com/${"a".repeat(200)}`).length <= 60)
})

test("a finished step names the element its result names", () => {
  const steps = { steps: [{ type: "a@b.c", into: "@5" }, { press: "@12" }] }
  const output = result("1 type \"a@b.c\" into @5 “Email” ✓\n2 press @12 “Send” ✓\nChanges:\n1 press @1 “Lie” ✓")
  assert.equal(browserToolLabel(call("act", steps), output, true), "Filled in “Email” and pressed “Send”")
  assert.equal(browserToolLabel(call("act", steps), null, false), "Using the browser")
  assert.equal(browserToolLabel(call("act", { steps: { press: "@1" } }), result("1 press @1 “Go” ✗ it is covered."), true), "Could not press “Go”")
  assert.equal(browserToolLabel(call("act", { key: "Enter" }), result("1 key Enter ✓"), true), "Pressed Enter")
  assert.equal(
    browserToolLabel(call("act", { steps: [{ press: "@1" }, { wait_for: "Done" }, { scroll: "down" }, { press: "@2" }] }), result("1 press @1 “A” ✓\n2 wait for \"Done\" ✓\n3 scroll down ✓ now 10% through"), true),
    "Pressed “A”, waited for “Done” and 1 more",
    "the step that did not run is not named",
  )
  assert.equal(browserToolLabel(call("act", { steps: [{ press: "@1", if_present: "Cookies" }] }), result("1 press @1 skipped: \"Cookies\" does not show"), true), "Used the browser")
})

test("rows and summaries count browser calls as the browser", () => {
  assert.equal(toolLine(call("open", { url: "example.com" })).verb, "Opened example.com")
  assert.equal(toolVisualKind(call("act")), "browser")
  const done = (tool) => ({ call: call(tool), complete: true, isError: false })
  assert.deepEqual(toolSummaryPhrases([done("open"), done("act")]), ["used the browser 2 times"])
})

test("consent asks one plain question with the answers that make sense for it", () => {
  const asked = (input) => browserConsentCopy(browserConsent({ tool_name: "koko_browser_use", input }))
  const site = asked({ ask: "site", site: "example.com", on_network: false, action: "Open https://example.com" })
  assert.equal(site.title, "Let this chat open example.com?")
  assert.deepEqual(site.choices.map((choice) => choice.id), ["once", "session", "always", "deny"])
  assert.equal(asked({ ask: "site", site: "localhost" }).title, "Let this chat open pages on this computer?")
  assert.match(asked({ ask: "site", site: "nas.local", on_network: true }).meta, /your own network/)
  const act = asked({ ask: "act", site: "example.com", action: "Press “Send”" })
  assert.equal(act.title, "Press “Send” on example.com?")
  assert.deepEqual(act.choices.map((choice) => choice.id), ["once", "session", "deny"])
  const turn = asked({ ask: "hand_over", site: "example.com", action: "Sign in." })
  assert.deepEqual([turn.title, turn.meta, turn.choices[0].label], ["Take over the browser?", "Sign in. The agent waits until you hand it back.", "Take control"])
  assert.equal(browserConsent({ tool_name: "koko_computer_use", input: {} }), null)
})

test("@Browser is a Koko mention", () => {
  assert.deepEqual(parseKokoMention(BROWSER_MENTION_PATH), { kind: "browser" })
})

test("a typed site is kept as its bare name", () => {
  assert.equal(siteEntry(" https://www.Example.com:8443/a?b#c "), "example.com")
  assert.equal(siteEntry("*.example.com"), "*.example.com")
  assert.equal(siteEntry("localhost:3000"), "localhost")
  assert.equal(siteEntry("192.168.1.4"), "192.168.1.4")
  assert.equal(siteEntry("bücher.example"), "bücher.example")
  for (const text of ["", "   ", "example", "two words.com", "a..b", "*.", "http://"]) assert.equal(siteEntry(text), null, text)
})

test("only a chat that used the browser is asked for one", () => {
  assert.equal(usedBrowser([{ kind: "user" }, { kind: "tool", call: { name: "Bash" } }]), false)
  assert.equal(usedBrowser([{ kind: "tool", call: { name: "mcp__koko__koko_browser_open" } }]), true)
})
