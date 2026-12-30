// Words for compaction (issue #295): the "Compact idle threads" and "Auto-compact at"
// settings, and the transcript notice an idle compaction leaves. GPUIX and mobile
// print the same text.
import type { IdleCompactionBlock } from "./transcript.ts"
import type { BackgroundCompactionDiscard, IdleCompaction, ProviderCommand, ProviderKind } from "./types.ts"

export const IDLE_COMPACTION_OPTIONS: readonly { value: IdleCompaction; label: string; description: string }[] = [
  {
    value: "when_you_return",
    label: "When you return",
    description: "When you come back to a long thread after its cache expired, the agent offers to compact it first.",
  },
  {
    value: "before_cache_expires",
    label: "Before the cache expires",
    description: "Threads over 200K tokens are compacted about 2 minutes before their prompt cache expires, while the history is still cached.",
  },
  {
    value: "never",
    label: "Never",
    description: "Threads keep their full history. Claude won’t ask again on this account, even if you change this later.",
  },
]

export function idleCompactionLabel(mode: IdleCompaction): string {
  return IDLE_COMPACTION_OPTIONS.find((option) => option.value === mode)?.label ?? IDLE_COMPACTION_OPTIONS[0]!.label
}

/** The account row's detail when it overrides the global choice ("Compacts before the cache expires"). */
export function idleCompactionDetail(mode: IdleCompaction): string {
  return mode === "before_cache_expires" ? "Compacts before the cache expires" : mode === "never" ? "Never compacts idle threads" : "Compacts when you return"
}

/** Thresholds offered for "Auto-compact at", in tokens. `null` keeps each agent's own limit. */
export const AUTO_COMPACT_CHOICES: readonly (number | null)[] = [null, 100_000, 150_000, 200_000, 300_000, 400_000, 500_000, 750_000, 1_000_000]

/** Harnesses whose own auto-compact limit Koko can set (`autoCompactWindow`, `model_auto_compact_token_limit`,
 * `compaction.buffer`, `compaction.thresholdTokens`). Pi, Cursor, Antigravity, Grok Build and Muse Code have none. */
export const AUTO_COMPACT_HARNESSES: readonly ProviderKind[] = ["claude-code", "codex", "opencode", "omp"]

/** Harnesses with a fixed manual compaction the daemon accepts (`is_compact_message`'s gate). */
export const MANUAL_COMPACTION_HARNESSES: readonly ProviderKind[] = ["claude-code", "codex", "opencode", "pi", "omp", "cursor", "grok-build", "muse"]

/**
 * Whether the compact action is offered: a fixed harness once it has a session, or a generic ACP
 * agent whose latest advertised commands include `compact`. The list is the thread's live
 * `providerCommands`, so a list that changes mid-session updates the action with it.
 */
export function canCompactThread(kind: ProviderKind, hasSession: boolean, commands: readonly ProviderCommand[] = []): boolean {
  if (!hasSession) return false
  if (MANUAL_COMPACTION_HARNESSES.includes(kind)) return true
  return kind === "acp" && commands.some((command) => command.name === "compact")
}

/** Harnesses Koko can compact before their cache expires (the daemon's `supports_idle_compaction`). */
export const IDLE_COMPACTION_HARNESSES: readonly ProviderKind[] = ["claude-code", "codex", "opencode", "pi", "omp"]

/** Labs: harnesses that can prepare a compacted copy in the background (the daemon's `BACKGROUND_COMPACTION_HARNESSES`). */
export const BACKGROUND_COMPACTION_HARNESSES: readonly ProviderKind[] = ["claude-code", "codex", "opencode", "pi", "omp"]

/** When a background copy starts when the setting names none, in percent of the compaction limit. */
export const DEFAULT_BACKGROUND_START_PERCENT = 75

export const BACKGROUND_COMPACTION_COPY = {
  label: "Compact in the background",
  description:
    "Near the limit, Koko prepares a compacted copy while you keep working and switches to it before your next message, so you don't wait for a compaction. The copy costs extra tokens; if anything changed, Koko throws it away and the agent compacts as usual. Codex and OpenCode 2.3.1 or later write the summary themselves instead; Codex through a custom provider or proxy needs remote compaction v2 there. Takes effect when the agent next starts.",
} as const

const DISCARD_LABELS: Record<BackgroundCompactionDiscard, string> = {
  stale: "the agent compacted on its own",
  session_changed: "the chat moved to another session",
  reverted: "the conversation was rewound",
  cleared: "a new session started",
  attachment: "a later message had an attachment",
  tail_too_large: "too much happened since it was prepared",
  validation_failed: "the compacted copy did not check out",
  failed: "the agent could not prepare it",
  setting_off: "the setting was turned off",
  superseded: "you asked to compact",
  shutdown: "Koko stopped before it was used",
}

/** The notice for a switch to a background copy (the daemon's `background_compaction_text`). `after` is absent for
 * agents that report the compacted size only with their next reply. */
export function backgroundCompactionText(before: number, after?: number | null): string {
  if (after == null) return `Compacted in the background from ${tokenSize(before)} tokens`
  return `Compacted in the background: ${tokenSize(before)} → ${tokenSize(after)} tokens`
}

/** The notice for a discarded background copy (the daemon's `background_compaction_discarded_text`). */
export function backgroundCompactionDiscardedText(reason: BackgroundCompactionDiscard): string {
  return `Background compaction not used: ${DISCARD_LABELS[reason] ?? "it was no longer safe to use"}`
}

/** 312 000 → "312K", 1 000 000 → "1M", 750 → "750". A count that rounds
 * up to the next unit takes that unit: 999 500 is "1M", never "1000K". */
export function tokenSize(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0"
  if (Math.round(tokens) < 1000) return String(Math.round(tokens))
  const thousands = Math.round(tokens / 1000)
  if (thousands < 1000) return `${thousands}K`
  const millions = tokens / 1_000_000
  return `${Number.isInteger(millions) ? millions : millions.toFixed(1).replace(/\.0$/, "")}M`
}

export function autoCompactLabel(tokens: number | null | undefined): string {
  return tokens ? tokenSize(tokens) : "Default"
}

/** Where auto-compaction starts on a context meter, from a reported or configured
 * threshold only. `null` when unknown, or at or past the window (no mark to draw). */
export function autoCompactMark(threshold: number | null | undefined, windowTokens: number | null | undefined): { tokens: number; fraction: number; label: string } | null {
  if (!threshold || !windowTokens || !Number.isFinite(threshold) || !Number.isFinite(windowTokens)) return null
  if (threshold <= 0 || windowTokens <= 0 || threshold >= windowTokens) return null
  return { tokens: threshold, fraction: threshold / windowTokens, label: `Auto-compacts at ${tokenSize(threshold)} tokens` }
}

export const IDLE_COMPACTION_COPY = {
  running: "Compacting…",
  title: "Compacted",
  failedTitle: "Not compacted",
  body: "Your next message starts from a summary instead of re-reading the whole thread.",
  failedBody: "The thread keeps its full history. Send a message to continue.",
  settings: "Change in Settings",
} as const

/** The row's label: "Compacting…", then "Compacted while you were away · 14:58". */
export function idleCompactionRowLabel(block: Pick<IdleCompactionBlock, "finishedAt" | "failed">, time: string): string {
  if (!block.finishedAt) return IDLE_COMPACTION_COPY.running
  return block.failed ? `Couldn’t compact while you were away · ${time}` : `Compacted while you were away · ${time}`
}

/** "312K → 38K tokens · 2 minutes before the 1-hour cache expired". */
export function idleCompactionMeta(block: Pick<IdleCompactionBlock, "contextTokens" | "contextAfter" | "cacheExpiresAt" | "cacheTtlSeconds" | "at">): string {
  const size = block.contextAfter !== null ? `${tokenSize(block.contextTokens)} → ${tokenSize(block.contextAfter)} tokens` : `${tokenSize(block.contextTokens)} tokens`
  const timing = idleCompactionTiming(block)
  return timing ? `${size} · ${timing}` : size
}

/** "2 minutes before the 1-hour cache expired": how early an idle compaction ran, for a card that draws the sizes itself. */
export function idleCompactionTiming(block: Pick<IdleCompactionBlock, "cacheExpiresAt" | "cacheTtlSeconds" | "at">): string | null {
  const lead = Math.max(1, Math.round((Date.parse(block.cacheExpiresAt) - Date.parse(block.at)) / 60_000))
  const ttl = block.cacheTtlSeconds
  const cache = ttl ? (ttl % 3600 === 0 ? `${ttl / 3600}-hour cache` : `${Math.round(ttl / 60)}-minute cache`) : "cache"
  if (!Number.isFinite(lead)) return null
  return `${lead} minute${lead === 1 ? "" : "s"} before the ${cache} expired`
}

/** Turns Koko started to compact an idle thread. Their end is not news: no unread
 * mark, toast or notification, only the thread's notice row. One per follower. */
export class IdleCompactionTurns {
  private readonly turns = new Set<string>()

  /** Whether the event belongs to an idle compaction and should pass silently. */
  silent(event: { kind: string; turn_id?: string | null }): boolean {
    if (event.kind === "idle_compaction_started") {
      if (event.turn_id) this.turns.add(event.turn_id)
      if (this.turns.size > 64) this.turns.delete(this.turns.values().next().value!)
      return true
    }
    if ((event.kind === "turn_completed" || event.kind === "turn_failed") && event.turn_id) return this.turns.delete(event.turn_id)
    return false
  }
}

// ---- the harness's own compaction (an agent compacting mid-turn, or `/compact`) ----
// Every harness words it differently: Claude and Pi say "compacting context" then "Context compacted to 38000 tokens",
// Codex "Compacting context…" then "Context compacted", OpenCode "context compacted", Cursor "Cursor compacted the
// conversation". The projection folds the pair into one row (`transcript.ts` `foldCompactionNotices`) and GPUIX draws it
// with sizes instead of words (`Compaction.tsx`).

export interface HarnessCompaction {
  state: "running" | "done"
  /** Context size before, when the harness reported it (Claude's `pre_tokens`). */
  before: number | null
  /** Context size after, when the harness reported it (Claude's `post_tokens`, or "to N tokens" in the text). */
  after: number | null
  trigger: "auto" | "manual" | null
  /** When the compaction started, once its finish was folded into its start. */
  startedAt: string | null
}

export const HARNESS_COMPACTION_COPY = {
  running: "Compacting context…",
  done: "Context compacted",
  stopped: "Compaction stopped",
} as const

const RUNNING_TEXT = /^(automatically )?compacting context( ?(…|\.\.\.))?$/i
const DONE_TEXT = /^(context compacted|cursor compacted the conversation)/i
const AFTER_TEXT = /\bto (\d+) tokens\b/i

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null)

/** A notice from the harness's own compaction, read from its words and data; `null` for any other notice. */
export function harnessCompaction(text: string, data: unknown): HarnessCompaction | null {
  const meta = record(data)
  if (meta && typeof meta.kind === "string") return null // Koko's own notices (idle, background, accounts) carry a kind.
  const running = RUNNING_TEXT.exec(text.trim())
  const done = !running && DONE_TEXT.test(text.trim())
  if (!running && !done) return null
  const trigger = meta?.trigger === "auto" || meta?.trigger === "manual" ? meta.trigger : running?.[1] ? "auto" : null
  const fromText = AFTER_TEXT.exec(text)
  return {
    state: running ? "running" : "done",
    before: count(meta?.pre_tokens),
    after: done ? count(meta?.post_tokens) ?? (fromText ? Number(fromText[1]) : null) : null,
    trigger,
    startedAt: typeof meta?.compaction_started_at === "string" ? meta.compaction_started_at : null,
  }
}

/** How much smaller the context got, as a whole percentage: 312K → 38K is 88. `null` without both sizes, and when
 * the shrink rounds to nothing, so the pill never reads "−0%". Tokens left cap it at 99, never "−100%". */
export function compactionSaving(before: number | null | undefined, after: number | null | undefined): number | null {
  if (!before || after == null || !Number.isFinite(before) || !Number.isFinite(after) || after < 0 || after >= before) return null
  const saving = Math.round((1 - after / before) * 100)
  if (saving === 0) return null
  return after > 0 ? Math.min(99, saving) : saving
}

/** "312K → 38K", "now 38K", or `null` when the harness reported no size. */
export function compactionSizes(before: number | null | undefined, after: number | null | undefined): string | null {
  if (before && after != null) return `${tokenSize(before)} → ${tokenSize(after)}`
  if (after != null) return `now ${tokenSize(after)}`
  if (before) return `from ${tokenSize(before)}`
  return null
}

/** "12s", "1m 04s": how long a compaction took. `null` when either end is unknown. */
export function compactionDuration(startedAt: string | null | undefined, finishedAt: string | null | undefined): string | null {
  if (!startedAt || !finishedAt) return null
  const ms = Date.parse(finishedAt) - Date.parse(startedAt)
  if (!Number.isFinite(ms) || ms < 0) return null
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
}

/** The hover line under a finished compaction: "Auto-compacted · 312K → 38K tokens · took 24s". */
export function harnessCompactionDetail(compaction: HarnessCompaction, finishedAt: string | null): string {
  const head = compaction.trigger === "auto" ? "Auto-compacted" : compaction.trigger === "manual" ? "Compacted on request" : "Compacted"
  const sizes = compactionSizes(compaction.before, compaction.after)
  const took = compactionDuration(compaction.startedAt, finishedAt)
  return [head, sizes && `${sizes} tokens`, took && `took ${took}`].filter(Boolean).join(" · ")
}
