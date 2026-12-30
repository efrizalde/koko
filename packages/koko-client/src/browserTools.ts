// Koko's own browser tools (`koko_browser_*`) in words, the same on phone and desktop: what a tool row says, and what
// the daemon's consent card asks.
import type { ApprovalDecision, ApprovalRequest, JsonValue, ToolCall } from "./types.ts"
import { surfaceOutputText } from "./toolSurface.ts"

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const string = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

export type BrowserTool = "open" | "read" | "act" | "screenshot" | "script"

/** Which of Koko's browser tools a call is, under any harness's namespacing. */
export function browserTool(name: string): BrowserTool | null {
  return (/koko_browser_(open|read|act|screenshot|script)$/.exec(name.toLowerCase())?.[1] as BrowserTool | undefined) ?? null
}

/** Whether an agent used the browser in what is loaded of a chat. Only then is it worth asking for one. */
export function usedBrowser(blocks: readonly { kind: string; call?: { name: string } }[]): boolean {
  return blocks.some((block) => block.kind === "tool" && !!block.call && browserTool(block.call.name) !== null)
}

/** `https://www.example.com/docs/?q=1` as a person says it: `example.com/docs`. */
export function shortAddress(address: string): string {
  const bare = address.trim().replace(/^[a-z][a-z\d+.-]*:\/\//i, "").replace(/[?#].*$/, "").replace(/\/$/, "")
  // Sign-in details ride in the authority (`user:secret@example.com`), never in
  // the label: drop everything up to its last `@`. An `@` in the path, as in
  // `example.com/@handle`, is part of the address and stays.
  const slash = bare.indexOf("/")
  const authority = slash === -1 ? bare : bare.slice(0, slash)
  const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/^www\./i, "")
  const shown = slash === -1 ? host : host + bare.slice(slash)
  return shown.length > 60 ? `${shown.slice(0, 59)}…` : shown
}

const clip = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const quoted = (text: string) => `“${clip(text)}”`

/** One finished step of `koko_browser_act`: what it did, from its input and the name its result line gave the element. */
function stepWords(step: Record<string, unknown>, result: string): string {
  if (/ skipped: /.test(result)) return ""
  // `1 press @12 “Search” ✓`: a quoted name in curly quotes is the element's, one in straight quotes is typed text.
  const names = [...result.matchAll(/“([^”]*)”/g)].map((match) => match[1]!)
  const name = names[0] ? quoted(names[0]) : ""
  const failed = result.includes("✗")
  const say = (done: string, failure: string) => (failed ? `Could not ${failure}` : done)
  const press = string(step.press) || string(step.click) || string(step.tap)
  if (press || step.click_at) return say(`Pressed ${name || "the page"}`, `press ${name || "the page"}`)
  if (typeof step.dialog === "string") return say("Answered the page", "answer the page")
  if (typeof step.type === "string") return name ? say(`Filled in ${name}`, `fill in ${name}`) : say(`Typed ${quoted(step.type)}`, "type")
  if (step.set) return say(`Set ${name || "a field"}`, `set ${name || "a field"}`)
  if (string(step.key)) return say(`Pressed ${string(step.key)}`, `press ${string(step.key)}`)
  if (string(step.scroll)) return say("Scrolled", "scroll")
  if (step.hover) return say(`Pointed at ${name || "the page"}`, `point at ${name || "the page"}`)
  if (step.drag) return say(`Dragged ${name || "an element"}`, `drag ${name || "an element"}`)
  if (Array.isArray(step.upload)) {
    const files = step.upload.map(string).filter(Boolean).map((path) => path.split(/[\\/]/).at(-1)!)
    const what = files.length === 1 ? clip(files[0]!) : `${files.length} files`
    return say(`Uploaded ${what}`, `upload ${what}`)
  }
  if (string(step.wait_for)) return say(`Waited for ${quoted(string(step.wait_for))}`, `find ${quoted(string(step.wait_for))}`)
  if (step.wait_for_url || step.wait_ms) return say("Waited", "wait")
  return ""
}

function actLabel(input: Record<string, unknown>, output: JsonValue | null): string {
  const given = Array.isArray(input.steps) ? input.steps : input.steps ? [input.steps] : [input]
  // The result opens with a line per step, numbered from 1. What follows holds the page's own words, so stop there.
  const lines = new Map<number, string>()
  for (const line of surfaceOutputText(output).split("\n")) {
    const match = /^(\d+) (.*)$/.exec(line)
    if (!match) break
    lines.set(Number(match[1]), match[2]!)
  }
  const words = given.flatMap((step, index) => {
    const result = lines.get(index + 1)
    // A step without a line did not run.
    if (!result && lines.size > 0) return []
    return stepWords(record(step), result ?? "") || []
  })
  const said = words.filter((word, index) => word !== words[index - 1])
  if (said.length === 0) return "Used the browser"
  const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)
  if (said.length === 1) return said[0]!
  if (said.length === 2) return `${said[0]} and ${lower(said[1]!)}`
  return `${said[0]}, ${lower(said[1]!)} and ${said.length - 2} more`
}

/** A tool row's sentence for a browser call. */
export function browserToolLabel(call: ToolCall, output: JsonValue | null, complete: boolean, isError = false): string {
  const tool = browserTool(call.name)
  const input = record(call.input)
  const say = (doing: string, done: string, failed: string) => (isError ? `Failed to ${failed}` : complete ? done : doing)
  switch (tool) {
    case "open": {
      if (string(input.hand_over)) return say("Waiting for you in the browser", "Handed you the browser", "hand you the browser")
      const where = string(input.url) ? shortAddress(string(input.url)) : string(input.file).split(/[\\/]/).at(-1) ?? ""
      if (where) return say(`Opening ${where}`, `Opened ${where}`, `open ${where}`)
      if (input.go === "back") return say("Going back", "Went back", "go back")
      if (input.go === "forward") return say("Going forward", "Went forward", "go forward")
      if (input.go === "reload") return say("Reloading the page", "Reloaded the page", "reload the page")
      if (input.close === "all") return say("Closing the browser", "Closed the browser", "close the browser")
      if (input.close) return say("Closing a tab", "Closed a tab", "close a tab")
      if (input.size || input.theme) return say("Changing the page size", "Changed the page size", "change the page size")
      return say("Switching tabs", "Switched tabs", "switch tabs")
    }
    case "read": {
      const what = input.what === "console" ? "the console" : input.what === "network" ? "the page's requests" : input.what === "tabs" ? "the open tabs" : "the page"
      const query = string(input.query)
      if (query) return say(`Searching ${what} for ${quoted(query)}`, `Searched ${what} for ${quoted(query)}`, `search ${what}`)
      return say(`Reading ${what}`, `Read ${what}`, `read ${what}`)
    }
    case "act":
      return say("Using the browser", actLabel(input, output), "use the browser")
    case "screenshot":
      return say("Taking a screenshot of the page", "Took a screenshot of the page", "take a screenshot of the page")
    case "script":
      return say("Running a script on the page", "Ran a script on the page", "run a script on the page")
    default:
      return say("Using the browser", "Used the browser", "use the browser")
  }
}

/** `tool_name` of the daemon's consent card for browser use. */
export const BROWSER_APPROVAL_TOOL = "koko_browser_use"

/** Koko's own consent for the browser, asked by the daemon rather than a harness. */
export interface BrowserConsent {
  /** Open a site, press something with a lasting effect, give it files, or let the user take over. */
  ask: "site" | "act" | "upload" | "hand_over"
  /** The site's host name, or null for pages of the computer the browser runs on. */
  site: string | null
  /** The site is on the user's own network. */
  onNetwork: boolean
  /** The step that asks, e.g. `Press “Send”`. */
  action: string
}

export function browserConsent(approval: Pick<ApprovalRequest, "tool_name" | "input">): BrowserConsent | null {
  if (approval.tool_name !== BROWSER_APPROVAL_TOOL) return null
  const input = record(approval.input)
  const ask = string(input.ask)
  const site = string(input.site)
  return {
    ask: ask === "act" || ask === "upload" || ask === "hand_over" ? ask : "site",
    site: site && site !== "localhost" ? site : null,
    onNetwork: input.on_network === true,
    action: string(input.action),
  }
}

export interface BrowserConsentChoice {
  id: "once" | "session" | "always" | "deny"
  label: string
  decision: ApprovalDecision
}

/** The card's question, what it means, and its answers, the yes for now first. */
export function browserConsentCopy(consent: BrowserConsent): { title: string; meta: string; choices: BrowserConsentChoice[] } {
  const once = (label: string): BrowserConsentChoice => ({ id: "once", label, decision: { decision: "allow_once" } })
  const session = (label: string): BrowserConsentChoice => ({ id: "session", label, decision: { decision: "allow_always" } })
  const deny = (label: string): BrowserConsentChoice => ({ id: "deny", label, decision: { decision: "deny" } })
  const where = consent.site ?? "pages on this computer"
  // The question names the site already.
  const here = consent.site ? "this site" : "these pages"
  switch (consent.ask) {
    case "hand_over":
      return {
        title: "Take over the browser?",
        meta: consent.action ? `${consent.action.replace(/[.\s]+$/, "")}. The agent waits until you hand it back.` : "The agent waits until you hand it back.",
        choices: [once("Take control"), deny("Not now")],
      }
    case "act":
      return {
        title: consent.site ? `${consent.action} on ${consent.site}?` : `${consent.action}?`,
        meta: "This may send, change or delete something there.",
        choices: [once("Allow once"), session(`Allow on ${here} in this chat`), deny("No")],
      }
    case "upload":
      return {
        title: consent.site ? `${consent.action} to ${consent.site}?` : `${consent.action}?`,
        meta: "The page gets the file's contents.",
        choices: [once("Allow once"), session(`Allow uploads to ${here} in this chat`), deny("No")],
      }
    default:
      return {
        title: `Let this chat open ${where}?`,
        meta: consent.onNetwork
          ? "It is on your own network. The browser is private to this chat and has none of your sign-ins."
          : "The browser is private to this chat and has none of your sign-ins.",
        choices: [once("Allow for this turn"), session("Allow in this chat"), { id: "always", label: `Always allow ${where}`, decision: { decision: "submit", response: { scope: "always" } } }, deny("No")],
      }
  }
}

/** A typed site or address as the settings keep it (`example.com`, `*.example.com`), null when it names no site. */
export function siteEntry(text: string): string | null {
  const typed = text.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "")
  const wide = typed.startsWith("*.") ? "*." : ""
  const host = typed.slice(wide.length).replace(/:\d+$/, "").replace(/\.$/, "").replace(/^www\.(?=.*\.)/, "")
  if (host.length > 253 || !/^[\p{L}\p{N}]([\p{L}\p{N}.-]*[\p{L}\p{N}])?$/u.test(host) || host.includes("..")) return null
  return host === "localhost" || host.includes(".") ? wide + host : null
}
