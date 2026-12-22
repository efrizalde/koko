// Run or insert a shell code block in the thread's terminal (#254, #104). The block's exact text goes to a shell terminal
// of the thread on the thread's own machine: an open shell terminal tab is reused, else a fresh terminal
// opens in the thread's working directory. Nothing runs without the click that calls this.
import { isShellLanguage, suggestedCommandText, terminalInputText } from '../../../../packages/koko-client/src/shellCode.ts'
import type { TerminalInfo } from '../../../../packages/koko-client/src/types.ts'
import { getFocusedPaneId, requireThreadClient } from '../state.ts'
import { getGroup, groupsOfThread } from '../split/store.ts'
import { openTerminalTab } from '../tabs/open.ts'
import { noteInsertedSuggestion } from '../terminal/suggestion.ts'
import { tabKey, type Group, type Tab } from '../tabs/model.ts'
import type { MarkdownPart } from './markdown.tsx'

export { isShellLanguage, suggestedCommandText, terminalInputText }

/**
 * Whether a code part may offer Run: a shell language, a closed fence (the text is the whole command, not a
 * reply cut off mid-block), and the whole block on screen (a collapsed multi-chunk block is display-truncated,
 * so the reader has not seen all of what would run). Streaming turns never reach the settled code rows, so no
 * separate streaming gate is needed here.
 */
export function runnableCode(part: MarkdownPart, chunkCount: number, expanded: boolean): boolean {
  return part.kind === 'code' && isShellLanguage(part.language) && part.closed === true && (chunkCount <= 1 || expanded) && part.text.trim().length > 0
}

type TerminalTab = Extract<Tab, { kind: 'terminal' }>

/** A shell terminal tab: agent-CLI terminals carry `cli` and must never receive shell text. */
const isShellTab = (tab: Tab): tab is TerminalTab => tab.kind === 'terminal' && !tab.cli && !tab.machineId

/**
 * The open shell terminal to reuse, or null. The focused group's active terminal wins (it is the one the
 * reader is looking at), then any group's active shell terminal, then the first shell terminal tab. Only
 * terminals the daemon still reports alive qualify.
 */
export function reusableTerminal(groups: { leafId: string; group: Group }[], focusedLeaf: string, alive: ReadonlySet<string>): string | null {
  const shellTabs = groups.flatMap(({ group }) => group.tabs.filter(isShellTab)).filter((tab) => alive.has(tab.id))
  if (!shellTabs.length) return null
  const focused = groups.find(({ leafId }) => leafId === focusedLeaf)?.group
  const activeOf = (group: Group | undefined) => shellTabs.find((tab) => group && tabKey(tab) === group.active)
  return (activeOf(focused) ?? groups.map(({ group }) => activeOf(group)).find(Boolean) ?? shellTabs[0]!).id
}

export interface RunTerminalClient {
  call<M extends 'terminals.list' | 'terminals.create' | 'terminals.input'>(method: M, params: Record<string, unknown>): Promise<unknown>
  onNotification?(method: string, listener: (params: unknown) => void): () => void
}

export interface RunDeps {
  client: (threadId: string, machineId?: string) => RunTerminalClient
  groups: (threadId: string) => { leafId: string; group: Group }[]
  focusedLeaf: () => string
  openTab: (threadId: string, terminal: { id: string }) => void
  /** Resolves when a fresh shell has drawn its prompt (input typed earlier would echo twice). */
  awaitPrompt: (client: RunTerminalClient, terminalId: string) => Promise<void>
}

const b64 = (text: string) => Buffer.from(text).toString('base64')

/** Wait for a fresh shell's output to settle (350 ms quiet, 3 s at most), like the typed-terminal sheets. */
function awaitPrompt(client: RunTerminalClient, terminalId: string): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    let quiet: ReturnType<typeof setTimeout> | undefined
    const finish = () => { if (done) return; done = true; off(); clearTimeout(quiet); clearTimeout(cap); resolve() }
    const off = client.onNotification?.('terminal.output', (params) => {
      if ((params as { terminal_id?: string })?.terminal_id !== terminalId) return
      clearTimeout(quiet)
      quiet = setTimeout(finish, 350)
    }) ?? (() => {})
    const cap = setTimeout(finish, 3000)
  })
}

const defaultDeps: RunDeps = {
  // A user action keeps the throwing accessor: an away machine's error names the machine, and nothing runs.
  client: (threadId, machineId) => requireThreadClient(threadId, machineId) as unknown as RunTerminalClient,
  groups: (threadId) => groupsOfThread(threadId).map((leafId) => ({ leafId, group: getGroup(leafId) })),
  focusedLeaf: () => getFocusedPaneId(),
  openTab: (threadId, terminal) => { openTerminalTab(threadId, terminal) },
  awaitPrompt,
}

/** Send the prepared `payload` to the thread's terminal and bring that terminal forward. Returns the terminal id used. */
export async function runInTerminal(threadId: string, text: string, deps: RunDeps = defaultDeps): Promise<string> {
  return sendToThreadTerminal(threadId, terminalInputText(text), deps)
}

/**
 * Insert a suggested command at the thread terminal's prompt without running
 * it (#104): the sanitized single line, no trailing newline, terminal brought
 * forward so the person sees exactly what is waiting and presses Enter
 * themselves. Refuses before touching any terminal when the text is not one
 * safe line.
 */
export async function insertInTerminal(threadId: string, text: string, deps: RunDeps = defaultDeps): Promise<string> {
  const line = suggestedCommandText(text)
  if (!line) throw new Error('Only a single-line command can be inserted at the prompt without running it.')
  const id = await sendToThreadTerminal(threadId, line, deps)
  // Mark it in that terminal until the person edits or runs the line (#104).
  noteInsertedSuggestion(id, line)
  return id
}

async function sendToThreadTerminal(threadId: string, payload: string, deps: RunDeps): Promise<string> {
  const client = deps.client(threadId)
  const { terminals } = (await client.call('terminals.list', { thread_id: threadId })) as { terminals: TerminalInfo[] }
  const alive = new Set(terminals.filter((t) => t.alive).map((t) => t.id))
  const reuse = reusableTerminal(deps.groups(threadId), deps.focusedLeaf(), alive)
  return sendCommand(threadId, payload, client, deps, reuse)
}

/** A project script must not type into an existing process or a shell whose directory has changed. */
export async function runInFreshTerminal(threadId: string, text: string, machineId?: string, deps: RunDeps = defaultDeps) {
  return sendCommand(threadId, terminalInputText(text), deps.client(threadId, machineId), deps, null)
}

async function sendCommand(threadId: string, payload: string, client: RunTerminalClient, deps: RunDeps, reuse: string | null) {
  const id = reuse ?? (await client.call('terminals.create', { thread_id: threadId, cols: 100, rows: 24 }) as TerminalInfo).id
  deps.openTab(threadId, { id })
  if (!reuse) await deps.awaitPrompt(client, id)
  await client.call('terminals.input', { terminal_id: id, data: b64(payload) })
  return id
}
