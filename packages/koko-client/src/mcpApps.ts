// MCP Apps (SEP-1865) host bridge: the JSON-RPC an app's page speaks over postMessage, ported from T3 Code's
// `packages/client-runtime/src/mcpApps/host.ts` (no ext-apps SDK), plus the consent rules of its `McpAppFrame.tsx`:
// a tool call asks first unless the tool is read-only (an app that reloads and repeats a call on its own keeps the
// answer it got, `McpAppAnswers`), a tool the app may not see is refused, `ui/message` asks every
// time, a link opens only after a press in the app, and a download asks first.
import type { McpApp } from "./types.ts"

export const MCP_APP_PROTOCOL_VERSION = "2026-01-26"
const MAX_MESSAGE_BYTES = 256 * 1024
const MAX_PENDING_REQUESTS = 16
const TEARDOWN_TIMEOUT_MS = 2000
export const MCP_APP_MIN_HEIGHT = 80
export const MCP_APP_DEFAULT_HEIGHT = 320
export const MCP_APP_MAX_HEIGHT = 2000
const encoder = new TextEncoder()

type JsonRpcId = string | number
type Obj = Record<string, unknown>
const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value)

export type McpAppDisplayMode = "inline" | "fullscreen" | "pip"

/** T3 Code's `PAGE_ACTIVATION_MS`: input elsewhere in the window this recently may be what left the app its activation. */
export const MCP_APP_PAGE_INPUT_MS = 5_000

/** Whether `ui/request-display-mode` may take the app full screen (T3's `requestDisplayMode`): a press in the app produced the
 *  request, nothing else in the window had input in the last 5 s, nothing is asking the person, and no other app is full screen. */
export function mcpAppMayGoFullscreen(state: { pressedInApp: boolean; sincePageInputMs: number; asking: boolean; otherFullscreen: boolean }): boolean {
  return state.pressedInApp && state.sincePageInputMs >= MCP_APP_PAGE_INPUT_MS && !state.asking && !state.otherFullscreen
}

export interface McpAppHostContext {
  theme: "light" | "dark"
  styles: { variables: Record<string, string> }
  displayMode: McpAppDisplayMode
  availableDisplayModes: McpAppDisplayMode[]
  /** `maxHeight`: the host sizes the frame to the app's reported height (spec "Container Dimensions"). */
  containerDimensions: { width: number; maxHeight: number } | { width: number; height: number }
  platform: "web" | "desktop" | "mobile"
  locale?: string
  timeZone?: string
  userAgent?: string
  deviceCapabilities?: { touch?: boolean; hover?: boolean }
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number }
  toolInfo?: { tool: unknown }
}

export interface McpAppCallToolResult {
  content: unknown[]
  structuredContent?: unknown
  isError?: boolean
  _meta?: unknown
}

export type McpAppDownload =
  | { kind: "embedded"; name: string; mimeType: string; bytes: Uint8Array }
  | { kind: "link"; name: string; uri: string; mimeType?: string }

/** A refusal whose message the app sees ("Declined by the user.", or why its request failed). */
export class McpAppRefusal extends Error {}

export interface McpAppHostOptions {
  app: McpApp
  hostVersion: string
  post: (message: unknown) => void
  hostContext: () => McpAppHostContext
  callTool: (input: { name: string; arguments: Record<string, unknown> }) => Promise<McpAppCallToolResult>
  readResource: (input: { uri: string }) => Promise<unknown>
  openLink: (url: string) => Promise<void>
  sendMessage: (text: string) => Promise<void>
  /** Replaces what this app tells the agent with the next message; no content clears it. */
  updateModelContext: (context: { content?: unknown[]; structuredContent?: Obj }) => Promise<void>
  requestDisplayMode: (mode: McpAppDisplayMode) => Promise<McpAppDisplayMode>
  downloadFile: (files: McpAppDownload[]) => Promise<void>
  onRequestTeardown: () => void
  onSizeChanged: (size: { width?: number; height?: number }) => void
}

export interface McpAppHost {
  /** One message the app posted; the caller already checked it came from the app's document. */
  receive: (data: unknown) => void
  setToolCall: (call: { arguments: unknown; result: McpAppCallToolResult | undefined }) => void
  updateHostContext: () => void
  /** Asks the app to wrap up (`ui/resource-teardown`), then disposes the host. */
  teardown: () => Promise<void>
  dispose: () => void
}

function stringifyJson(value: unknown): string | undefined {
  try { return JSON.stringify(value) } catch { return undefined }
}
const isId = (value: unknown): value is JsonRpcId => typeof value === "string" || (typeof value === "number" && Number.isFinite(value))

const CONTENT_BLOCK_FIELDS = new Map<string, string[]>([["text", ["text"]], ["image", ["data", "mimeType"]], ["audio", ["data", "mimeType"]], ["resource_link", ["uri", "name"]]])
function isContentBlock(block: unknown): boolean {
  if (!isObject(block) || typeof block.type !== "string") return false
  if (block.type === "resource") {
    const resource = block.resource
    return isObject(resource) && typeof resource.uri === "string" && (typeof resource.text === "string" || typeof resource.blob === "string")
  }
  const fields = CONTENT_BLOCK_FIELDS.get(block.type)
  return fields !== undefined && fields.every((field) => typeof block[field] === "string")
}

/** Apps reject a whole notification over one field they do not accept (a null `_meta`, an image whose bytes were stripped). */
export function normalizeToolResult(result: unknown): McpAppCallToolResult {
  const record = isObject(result) ? result : {}
  return {
    content: Array.isArray(record.content) ? record.content.filter(isContentBlock) : [],
    ...(isObject(record.structuredContent) ? { structuredContent: record.structuredContent } : {}),
    ...(record.isError === true ? { isError: true } : {}),
    ...(isObject(record._meta) ? { _meta: record._meta } : {}),
  }
}

const errorMessage = (error: unknown) =>
  error instanceof McpAppRefusal || (error instanceof Error && error.message.trim() !== "") ? (error as Error).message : "Request failed."

export function makeMcpAppHost(options: McpAppHostOptions): McpAppHost {
  let initialized = false
  let disposed = false
  let toolCall: { arguments: unknown; result: McpAppCallToolResult | undefined } | undefined
  let toolCallSent = false
  let pending = 0
  let sentContext: McpAppHostContext | undefined
  let appDisplayModes: string[] | undefined
  let nextHostRequestId = 0
  const hostRequests = new Map<string, () => void>()

  const post = (message: unknown) => { if (!disposed) options.post(message) }
  const notify = (method: string, params: unknown) => post({ jsonrpc: "2.0", method, params })
  const respond = (id: JsonRpcId, result: unknown) => post({ jsonrpc: "2.0", id, result })
  const fail = (id: JsonRpcId, code: number, message: string) => post({ jsonrpc: "2.0", id, error: { code, message } })

  const sendToolCall = () => {
    if (!initialized || toolCall === undefined || toolCallSent) return
    toolCallSent = true
    notify("ui/notifications/tool-input", { arguments: isObject(toolCall.arguments) ? toolCall.arguments : {} })
    if (toolCall.result !== undefined) notify("ui/notifications/tool-result", normalizeToolResult(toolCall.result))
  }

  const answer = (id: JsonRpcId, run: () => Promise<unknown>) => {
    if (pending >= MAX_PENDING_REQUESTS) { fail(id, -32000, "Too many requests in flight."); return }
    pending += 1
    void run().then(
      (result) => { pending -= 1; respond(id, result) },
      (error: unknown) => { pending -= 1; fail(id, -32000, errorMessage(error)) },
    )
  }

  const handleRequest = (id: JsonRpcId, method: string, params: Obj) => {
    switch (method) {
      case "ui/initialize": {
        const declared = isObject(params.appCapabilities) ? params.appCapabilities.availableDisplayModes : undefined
        appDisplayModes = Array.isArray(declared) ? declared.filter((mode): mode is string => typeof mode === "string") : undefined
        sentContext = options.hostContext()
        const sandbox: Obj = {}
        if (options.app.csp) sandbox.csp = mcpAppCspForApp(options.app)
        if (options.app.permissions) sandbox.permissions = mcpAppPermissionsForApp(options.app)
        respond(id, {
          protocolVersion: MCP_APP_PROTOCOL_VERSION,
          hostInfo: { name: "koko", version: options.hostVersion },
          hostCapabilities: {
            openLinks: {}, serverTools: {}, serverResources: {}, logging: {},
            message: { text: {} },
            updateModelContext: { text: {}, structuredContent: {} },
            downloadFile: {},
            sandbox,
          },
          hostContext: sentContext,
        })
        return
      }
      case "ping": respond(id, {}); return
      case "tools/call": {
        const name = params.name, args = params.arguments ?? {}
        if (typeof name !== "string" || name.trim() === "" || !isObject(args)) { fail(id, -32602, "tools/call needs a tool name and object arguments."); return }
        answer(id, () => options.callTool({ name, arguments: args }).then(normalizeToolResult))
        return
      }
      case "resources/read": {
        const uri = params.uri
        if (typeof uri !== "string" || uri.trim() === "") { fail(id, -32602, "resources/read needs a uri."); return }
        answer(id, () => options.readResource({ uri }))
        return
      }
      case "ui/open-link": {
        const url = params.url
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) { fail(id, -32602, "Only http(s) links can be opened."); return }
        answer(id, () => options.openLink(url).then(() => ({})))
        return
      }
      case "ui/message": {
        // The SDK sends an array of content blocks; the spec text shows one block.
        const blocks = Array.isArray(params.content) ? params.content : [params.content]
        const texts = blocks.map((block) => isObject(block) && block.type === "text" && typeof block.text === "string" ? block.text : undefined)
        if (params.role !== "user" || texts.length === 0 || texts.includes(undefined)) { fail(id, -32602, "Only text messages from the user role are supported."); return }
        const text = texts.join("\n").trim()
        if (text === "") { fail(id, -32602, "ui/message needs non-empty text."); return }
        answer(id, () => options.sendMessage(text).then(() => ({})))
        return
      }
      case "ui/request-display-mode": {
        const current = options.hostContext().displayMode
        const mode = params.mode
        const allowed = typeof mode === "string" && options.hostContext().availableDisplayModes.includes(mode as McpAppDisplayMode) && (appDisplayModes === undefined || appDisplayModes.includes(mode))
        if (!allowed || mode === current) { respond(id, { mode: current }); return }
        answer(id, () => options.requestDisplayMode(mode as McpAppDisplayMode).then((result) => ({ mode: result })))
        return
      }
      case "ui/update-model-context": {
        const content = params.content, structured = params.structuredContent
        if ((content !== undefined && !Array.isArray(content)) || (structured !== undefined && !isObject(structured))) {
          fail(id, -32602, "Model context needs content blocks or an object of structured content.")
          return
        }
        answer(id, () => options.updateModelContext({ ...(content === undefined ? {} : { content }), ...(structured === undefined ? {} : { structuredContent: structured }) }).then(() => ({})))
        return
      }
      case "ui/download-file": {
        const files = readDownloads(params.contents)
        if (files === undefined) { fail(id, -32602, "ui/download-file needs embedded resources or resource links."); return }
        answer(id, () => options.downloadFile(files).then(() => ({}), (error: unknown) => error instanceof McpAppRefusal ? { isError: true } : Promise.reject(error)))
        return
      }
      default:
        fail(id, -32601, `Method not found: ${method}`)
    }
  }

  const handleNotification = (method: string, params: Obj) => {
    switch (method) {
      case "ui/notifications/initialized":
        if (initialized) return
        initialized = true
        sendToolCall()
        host.updateHostContext()
        return
      case "ui/notifications/size-changed": {
        const width = typeof params.width === "number" ? params.width : undefined
        const height = typeof params.height === "number" ? params.height : undefined
        if (width !== undefined || height !== undefined) options.onSizeChanged({ ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }) })
        return
      }
      case "ui/notifications/request-teardown":
        options.onRequestTeardown()
        return
    }
  }

  const host: McpAppHost = {
    receive: (data) => {
      if (disposed || !isObject(data) || data.jsonrpc !== "2.0") return
      const requestId = isId(data.id) && typeof data.method === "string" ? data.id : undefined
      const json = stringifyJson(data)
      if (json === undefined) { if (requestId !== undefined) fail(requestId, -32602, "Params must be JSON."); return }
      if (encoder.encode(json).byteLength > MAX_MESSAGE_BYTES) { if (requestId !== undefined) fail(requestId, -32600, "Message too large."); return }
      const method = data.method
      if (typeof method !== "string") {
        if (isId(data.id) && ("result" in data || "error" in data)) {
          const settle = hostRequests.get(String(data.id))
          if (settle) { hostRequests.delete(String(data.id)); settle() }
        }
        return
      }
      const { params: jsonParams } = JSON.parse(json) as { params?: unknown }
      const params = isObject(jsonParams) ? jsonParams : {}
      if (isId(data.id)) handleRequest(data.id, method, params)
      else handleNotification(method, params)
    },
    setToolCall: (call) => {
      // A running call has no result yet; only its completion may replace it.
      if (toolCall === undefined || !toolCallSent) {
        if (toolCall?.result === undefined) toolCall = call
        sendToolCall()
        return
      }
      if (toolCall.result !== undefined || call.result === undefined) return
      toolCall = { arguments: toolCall.arguments, result: call.result }
      notify("ui/notifications/tool-result", normalizeToolResult(call.result))
    },
    updateHostContext: () => {
      // Nothing before the app finishes initializing; it reads the context from the initialize response.
      if (!initialized || sentContext === undefined) return
      const next = options.hostContext()
      const changes: Obj = {}
      for (const key of Object.keys(next) as (keyof McpAppHostContext)[]) {
        if (JSON.stringify(next[key]) !== JSON.stringify(sentContext[key])) changes[key] = next[key]
      }
      sentContext = next
      if (Object.keys(changes).length > 0) notify("ui/notifications/host-context-changed", changes)
    },
    teardown: () => new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => { clearTimeout(timer); disposed = true; resolve() }
      if (disposed || !initialized) { finish(); return }
      const id = `koko-host-${nextHostRequestId++}`
      hostRequests.set(id, finish)
      timer = setTimeout(() => { hostRequests.delete(id); finish() }, TEARDOWN_TIMEOUT_MS)
      post({ jsonrpc: "2.0", id, method: "ui/resource-teardown", params: {} })
    }),
    dispose: () => { disposed = true },
  }
  return host
}

function downloadName(uri: unknown, name: unknown): string {
  const raw = typeof name === "string" && name.trim() !== "" ? name : typeof uri === "string" ? (uri.split(/[?#]/, 1)[0]?.split("/").filter(Boolean).at(-1) ?? "download") : "download"
  let safe = ""
  for (const char of raw) {
    const next = /[\\/:*?"<>|]/.test(char) || char.charCodeAt(0) < 32 ? "-" : char
    if (safe.length + next.length > 200) break
    safe += next
  }
  return safe || "download"
}

function base64Bytes(value: string): Uint8Array | undefined {
  try { return Uint8Array.from(atob(value), (c) => c.charCodeAt(0)) } catch { return undefined }
}
export function resourceBytes(content: unknown): Uint8Array | undefined {
  if (!isObject(content)) return undefined
  if (typeof content.text === "string") return encoder.encode(content.text)
  if (typeof content.blob === "string") return base64Bytes(content.blob)
  return undefined
}

function readDownloads(contents: unknown): McpAppDownload[] | undefined {
  if (!Array.isArray(contents) || contents.length === 0) return undefined
  const files: McpAppDownload[] = []
  for (const entry of contents) {
    if (!isObject(entry)) return undefined
    if (entry.type === "resource" && isObject(entry.resource)) {
      const bytes = resourceBytes(entry.resource)
      if (!bytes) return undefined
      files.push({ kind: "embedded", name: downloadName(entry.resource.uri, entry.resource.name), mimeType: typeof entry.resource.mimeType === "string" ? entry.resource.mimeType : "application/octet-stream", bytes })
    } else if (entry.type === "resource_link" && typeof entry.uri === "string") {
      files.push({ kind: "link", name: downloadName(entry.uri, entry.name), uri: entry.uri, ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}) })
    } else return undefined
  }
  return files
}

/** The app's declared CSP in the spec's own (camelCase) shape, for `hostCapabilities.sandbox`. */
export function mcpAppCspForApp(app: McpApp): Obj {
  const csp = app.csp ?? {}
  const out: Obj = {}
  if (csp.connect_domains?.length) out.connectDomains = csp.connect_domains
  if (csp.resource_domains?.length) out.resourceDomains = csp.resource_domains
  if (csp.frame_domains?.length) out.frameDomains = csp.frame_domains
  if (csp.base_uri_domains?.length) out.baseUriDomains = csp.base_uri_domains
  return out
}
export function mcpAppPermissionsForApp(app: McpApp): Obj {
  const p = app.permissions ?? {}
  const out: Obj = {}
  if (p.camera) out.camera = {}
  if (p.microphone) out.microphone = {}
  if (p.geolocation) out.geolocation = {}
  if (p.clipboard_write) out.clipboardWrite = {}
  return out
}
/** The frame's `allow` attribute for what the app asked for. */
export function mcpAppAllowAttribute(app: McpApp): string {
  const p = app.permissions ?? {}
  return [p.camera && "camera", p.microphone && "microphone", p.geolocation && "geolocation", p.clipboard_write && "clipboard-write"].filter(Boolean).join("; ")
}

export function clampMcpAppHeight(height: number): number {
  if (!Number.isFinite(height)) return MCP_APP_DEFAULT_HEIGHT
  return Math.round(Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, height)))
}

/** The spec's style variables from the host theme's tokens (`visualTheme`: `--background`, `--foreground`, …). */
export function mcpAppStyleVariables(theme: Record<string, string>): Record<string, string> {
  const pairs: [string, string | undefined][] = [
    ["--color-background-primary", theme["--background"]],
    ["--color-background-secondary", theme["--card"] ?? theme["--surface"]],
    ["--color-background-tertiary", theme["--muted"]],
    ["--color-background-inverse", theme["--foreground"]],
    ["--color-background-info", theme["--info"]],
    ["--color-background-danger", theme["--destructive-surface"]],
    ["--color-background-warning", theme["--warning-surface"]],
    ["--color-text-primary", theme["--foreground"]],
    ["--color-text-secondary", theme["--muted-foreground"]],
    ["--color-text-tertiary", theme["--muted-foreground"]],
    ["--color-text-inverse", theme["--background"]],
    ["--color-text-info", theme["--info-foreground"]],
    ["--color-text-danger", theme["--destructive-foreground"]],
    ["--color-text-success", theme["--success-foreground"]],
    ["--color-text-warning", theme["--warning-foreground"]],
    ["--color-border-primary", theme["--border"]],
    ["--color-border-secondary", theme["--input"] ?? theme["--border"]],
    ["--color-border-danger", theme["--destructive"]],
    ["--color-ring-primary", theme["--ring"] ?? theme["--accent"]],
    ["--font-sans", theme["--font-sans"]],
    ["--font-mono", theme["--font-mono"]],
    ["--border-radius-md", theme["--radius"]],
  ]
  const variables: Record<string, string> = {}
  for (const [name, value] of pairs) if (value) variables[name] = value
  return variables
}

/** The app's `ui/notifications/tool-result` from the stored tool output: Claude keeps MCP's result as `structured`
 * (`content` flattened beside it), Codex as `result`. */
export function mcpAppToolResult(output: unknown): McpAppCallToolResult | undefined {
  if (!isObject(output)) return undefined
  if (isObject(output.result) && Array.isArray(output.result.content)) return normalizeToolResult(output.result)
  if (isObject(output.structured) && ("content" in output.structured || "structuredContent" in output.structured)) {
    const structured = output.structured
    return normalizeToolResult({ ...structured, content: typeof structured.content === "string" ? [{ type: "text", text: structured.content }] : structured.content })
  }
  if (typeof output.content === "string") return { content: [{ type: "text", text: output.content }] }
  if (Array.isArray(output.content)) return normalizeToolResult({ content: output.content })
  return undefined
}

// ---- consent (T3's `McpAppFrame.tsx`) ----

/** What the person answered one app's tool calls. The caller keeps it while the app's page reloads (scrolling away
 *  unloads it), so a call the page makes by itself on every load asks once. A press in the app always asks. */
export interface McpAppAnswers {
  /** Tools the person refused. */
  declined: Set<string>
  /** What each allowed call returned, by tool and exact arguments. */
  results: Map<string, McpAppCallToolResult>
}
export const makeMcpAppAnswers = (): McpAppAnswers => ({ declined: new Set(), results: new Map() })

export interface McpAppConsentDeps {
  app: McpApp
  answers?: McpAppAnswers
  /** `threads.mcp_apps.tool`: whether the app may call it and whether it asks first. */
  toolInfo: (name: string) => Promise<{ callable: boolean; read_only: boolean; title?: string | null }>
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>
  read: (uri: string) => Promise<unknown>
  /** Ask the person; resolves true to go ahead. Undefined when no one can be asked here, or the app ended first. */
  ask: (request: McpAppAsk) => Promise<boolean | undefined>
  /** Whether a press inside the app's page just happened (the trusted wrapper reports it with each message). */
  pressedInApp: () => boolean
  openUrl: (url: string) => void
  /** Sends the text as the person's message in the thread; undefined when the thread cannot take one. */
  send: ((text: string) => Promise<void>) | undefined
  setContext: (context: { content?: unknown[]; structuredContent?: Obj }) => Promise<void>
  save: (file: { name: string; mimeType: string; bytes: Uint8Array }) => Promise<void>
}

/** What the person is asked. `detail` is the app's own words (arguments, message text, file names). */
export type McpAppAsk =
  | { kind: "tool"; server: string; tool: string; detail: string }
  | { kind: "message"; server: string; detail: string }
  | { kind: "download"; server: string; detail: string }

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024
const DECLINED = "Declined by the user."

async function approved(deps: McpAppConsentDeps, request: McpAppAsk, onDeclined?: () => void): Promise<void> {
  const answer = await deps.ask(request)
  if (answer === false) onDeclined?.()
  if (answer === undefined) throw new McpAppRefusal("Koko couldn't ask for approval here.")
  if (answer !== true) throw new McpAppRefusal(DECLINED)
}

/** The host callbacks with T3's consent rules applied. */
export function mcpAppConsent(deps: McpAppConsentDeps): Pick<McpAppHostOptions, "callTool" | "readResource" | "openLink" | "sendMessage" | "updateModelContext" | "downloadFile"> {
  const { app, answers = makeMcpAppAnswers() } = deps
  // Results from earlier loads of this page. Each is handed back once, so nothing the person allowed runs again unseen
  // and an app that polls still reaches its server.
  const earlier = new Map(answers.results)
  return {
    callTool: async ({ name, arguments: args }) => {
      const pressed = deps.pressedInApp()
      const info = await deps.toolInfo(name)
      if (!info.callable) throw new McpAppRefusal("This app can't call that tool.")
      if (info.read_only) return normalizeToolResult(await deps.call(name, args))
      const key = JSON.stringify([name, args])
      if (!pressed) {
        if (answers.declined.has(name)) throw new McpAppRefusal(DECLINED)
        const before = earlier.get(key)
        if (before) { earlier.delete(key); return before }
      }
      await approved(deps, { kind: "tool", server: app.server, tool: info.title || name, detail: JSON.stringify(args, null, 2) }, () => answers.declined.add(name))
      answers.declined.delete(name)
      const result = normalizeToolResult(await deps.call(name, args))
      answers.results.set(key, result)
      return result
    },
    readResource: ({ uri }) => deps.read(uri),
    openLink: async (url) => {
      if (!deps.pressedInApp()) throw new McpAppRefusal("Links open only from a click in the app.")
      deps.openUrl(url)
    },
    sendMessage: async (text) => {
      if (!deps.send) throw new McpAppRefusal("Messages can't be sent from here.")
      await approved(deps, { kind: "message", server: app.server, detail: text })
      await deps.send(text)
    },
    updateModelContext: (context) => deps.setContext(context),
    downloadFile: async (files) => {
      await approved(deps, { kind: "download", server: app.server, detail: files.map((file) => file.name).join(", ") })
      for (const file of files) {
        let bytes: Uint8Array | undefined
        let mimeType = file.mimeType ?? "application/octet-stream"
        if (file.kind === "embedded") bytes = file.bytes
        else {
          const read = await deps.read(file.uri)
          const content = isObject(read) && Array.isArray(read.contents) ? read.contents[0] : undefined
          bytes = resourceBytes(content)
          if (isObject(content) && typeof content.mimeType === "string") mimeType = content.mimeType
        }
        if (!bytes) throw new McpAppRefusal(`${file.name} has no contents.`)
        if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new McpAppRefusal(`${file.name} is too large to save.`)
        await deps.save({ name: file.name, mimeType, bytes })
      }
    },
  }
}
