// Context-aware quiet activity phrases shown under a Pal's floating avatar (no pills in chat).
// 11 categories × 10 phrases = 110 phrases adapted to whatever is happening in the background.

import type { PalConsultationToolActivity } from '../../../../packages/koko-client/src/types.ts'

export function consultationLabel(tool?: PalConsultationToolActivity | null): string {
  if (!tool) return 'Working on your reply'
  const name = tool.name.toLowerCase()
  const summary = tool.summary.trim()
  const detail = summary.toLowerCase() === name ? '' : summary.replace(/^(read|grep|search):\s*/i, '')
  if (/^(looking|reading|checking|searching|running|opening|fetching)\b/i.test(detail)) return detail
  if (/^(grep|rg|search|glob|find|list_files)$/.test(name)) return detail ? `Searching for ${detail}` : 'Searching files'
  if (/^(read|read_file|open_file|koko_read_file)$/.test(name)) return detail ? `Reading ${detail}` : 'Reading a file'
  if (/^(bash|shell|execute|exec_command|run_command)$/.test(name)) return 'Running a command'
  if (/web_?search/.test(name)) return 'Searching the web'
  if (/web_?fetch/.test(name)) return 'Reading a page'
  return detail || 'Using a tool'
}

export type PalActivityCategory =
  | 'working'
  | 'searching'
  | 'browsing'
  | 'compacting'
  | 'tidying'
  | 'delegating'
  | 'subagents'
  | 'testing'
  | 'waiting'
  | 'playful'
  | 'idle'

export const PAL_ACTIVITY_PHRASES: Record<PalActivityCategory, readonly string[]> = {
  working: [
    'Working on it…',
    'Combobulating…',
    'Tinkering under the hood…',
    'Wiring the pieces together…',
    'Polishing the rough edges…',
    'Hammering out the details…',
    'Stitching this cleanly…',
    'Riried stuff in progress…',
    'Cooking up a clean fix…',
    'Putting the bolts back in…',
  ],
  searching: [
    'Searching the codebase…',
    'Rummaging through files…',
    'Tracing the call graph…',
    'Skimming the docs…',
    'Flipping through logs…',
    'Sniffing out references…',
    'Following the breadcrumbs…',
    'Peeking at git history…',
    'Scanning for clues…',
    'Reading between the lines…',
  ],
  browsing: [
    'Browsing the web…',
    'Opening a page…',
    'Reading the site…',
    'Clicking around…',
    'Following a link…',
    'Filling in a form…',
    'Scrolling for the good part…',
    'Looking at the page…',
    'Waiting for a page to load…',
    'Comparing tabs…',
  ],
  compacting: [
    'Compacting conversation…',
    'Folding old notes neatly…',
    'Distilling the thread…',
    'Packing the context tighter…',
    'Trimming the paper trail…',
    'Compressing long memories…',
    'Keeping only what matters…',
    'Summarizing earlier turns…',
    'Squeezing out the fluff…',
    'Archiving older chatter…',
  ],
  tidying: [
    'Tidying up…',
    'Reviewing recent chats…',
    'Sorting lasting memories…',
    'Merging duplicate notes…',
    'Sweeping stale facts…',
    'Filing this away for later…',
    'Updating SOUL.md notes…',
    'Dusting off old skills…',
    'Organizing your preferences…',
    'Running nightly review…',
  ],
  delegating: [
    'Delegating to a helper…',
    'Handing off a thread…',
    'Passing the baton…',
    'Asking another thread…',
    'Splitting the workload…',
    'Syncing with a sibling thread…',
    'Dispatching a focused task…',
    'Coordinating parallel runs…',
    'Checking in on a delegate…',
    'Waiting on a thread reply…',
  ],
  subagents: [
    'Spinning up subagents…',
    'Sending out a small fleet…',
    'Spawning child agents…',
    'Fanning out subagents…',
    'Gathering subagent reports…',
    'Herding child threads…',
    'Running parallel scouts…',
    'Merging subagent findings…',
    'Briefing a specialist…',
    'Listening for child pings…',
  ],
  testing: [
    'Running the test suite…',
    'Double-checking the build…',
    'Validating every token…',
    'Linting the changed files…',
    'Verifying the diff…',
    'Checking for regressions…',
    'Snapshotting the output…',
    'Making sure nothing broke…',
    'Re-running a flaky check…',
    'Green-lighting the changes…',
  ],
  waiting: [
    'Waiting for your nod…',
    'Needs your approval…',
    'Holding at a safety gate…',
    'Pausing for confirmation…',
    'Ready when you confirm…',
    'Checking permission first…',
    'Awaiting your go-ahead…',
    'Hands off until you say go…',
    'Parked on a tool prompt…',
    'Standing by for your click…',
  ],
  playful: [
    'Hush hush hush…',
    'Doing top-secret Pal things…',
    'Scheming something tidy…',
    'Caffeinating the neurons…',
    'Vibe-checking the logic…',
    'Whispering to the compiler…',
    'Untangling digital spaghetti…',
    'Consulting the rubber duck…',
    'Channeling peak laziness…',
    'Sprinkling a bit of magic…',
  ],
  idle: [
    'Ready whenever you are',
    'Lounging by the terminal',
    'All quiet on this desk',
    'Listening with half an ear',
    'Parked and ready',
    'Waiting for your next spark',
    'Nothing urgent on the plate',
    'Fresh coffee, clean slate',
    'Standing by',
    'Hush hush, standing by',
  ],
}

export const PAL_ACTIVITY_PHRASE_COUNT = Object.values(PAL_ACTIVITY_PHRASES).reduce((sum, list) => sum + list.length, 0)

function hashSeed(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** Pick a deterministic phrase for a category, advancing cleanly with `tick`. */
export function pickPalActivityPhrase(category: PalActivityCategory, seed: string, tick = 0): string {
  const list = PAL_ACTIVITY_PHRASES[category]
  const index = (hashSeed(seed) + Math.max(0, Math.floor(tick))) % list.length
  return list[index]!
}

export interface PalActivitySignals {
  mark: 'waiting' | 'error' | 'working' | 'unread' | 'paused' | 'none'
  /** Optional active tool/operation hint (e.g. from the live turn). */
  toolName?: string | null
  compacting?: boolean
  delegating?: boolean
  subagentCount?: number
  reviewing?: boolean
}

/** Infer the best activity category from live background signals. */
export function resolvePalActivityCategory(signals: PalActivitySignals): PalActivityCategory {
  if (signals.mark === 'waiting') return 'waiting'
  if (signals.compacting) return 'compacting'
  if ((signals.subagentCount ?? 0) > 0) return 'subagents'
  if (signals.delegating) return 'delegating'
  if (signals.reviewing) return 'tidying'
  const tool = (signals.toolName ?? '').toLowerCase()
  if (tool) {
    if (/(^|_)koko_browser_/.test(tool)) return 'browsing'
    if (/(compact|summariz)/.test(tool)) return 'compacting'
    if (/(subagent|invoke_subagent|spawn)/.test(tool)) return 'subagents'
    if (/(delegate|send_message|thread_send)/.test(tool)) return 'delegating'
    if (/(grep|find|search|read|glob|ls|list)/.test(tool)) return 'searching'
    if (/(test|nextest|lint|clippy|tsc|typecheck|check|verify)/.test(tool)) return 'testing'
    if (/(memory|tidy|review|soul)/.test(tool)) return 'tidying'
  }
  if (signals.mark === 'working') return 'working'
  return 'idle'
}
