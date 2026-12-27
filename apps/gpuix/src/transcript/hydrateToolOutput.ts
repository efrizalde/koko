import { DeferredReads } from '../shell/deferredReads.ts'
import type { Block, ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadId, ThreadsToolOutputResult } from '../../../../packages/koko-client/src/types.ts'

export type HydrateToolBlock = Extract<Block, { kind: 'tool' }>

export interface ToolOutputHydrationDeps {
  open(threadId: ThreadId): ThreadState | undefined
  session(threadId: ThreadId): unknown
  environment(): unknown
  setOpen(threadId: ThreadId, open: ThreadState): void
  fetch(threadId: ThreadId, block: HydrateToolBlock, throughSeq: number, includeStream: boolean): Promise<ThreadsToolOutputResult>
  report(error: unknown): void
  scheduleFrame(run: () => void): () => void
}

interface Completion {
  entry: Entry
  result: ThreadsToolOutputResult
  requestedStream: boolean
}

interface Entry {
  key: string
  threadId: ThreadId
  callId: string
  seq: number
  session: unknown
  environment: unknown
  wantStream: boolean
  /** A background read nobody asked to see (a delegation row naming its child): a failure stays quiet. */
  quiet: boolean
  done: boolean
  resolve: () => void
  promise: Promise<void>
}

const entryKey = (threadId: ThreadId, callId: string, seq: number) => `${threadId}:${callId}:${seq}`
const blockKey = (callId: string, seq: number) => `${callId}:${seq}`

function findBlock(blocks: readonly Block[], callId: string, seq: number): HydrateToolBlock | undefined {
  for (const block of blocks) {
    if (block.kind === 'tool' && block.call.id === callId && block.seq === seq) return block
  }
  return undefined
}

/** Only fill fields that are still omitted on the freshest block; a live stream
 *  or replacement that arrived while the read was in flight stays authoritative. */
function applyResult(current: HydrateToolBlock, result: ThreadsToolOutputResult, requestedStream: boolean): HydrateToolBlock | null {
  if (!current.outputOmitted && !current.streamOmitted) return null
  let next: HydrateToolBlock | null = null
  if (current.outputOmitted) {
    next = {
      ...current,
      output: result.output,
      outputOmitted: false,
      isError: result.is_error,
    }
  }
  if (current.streamOmitted && requestedStream) {
    next = {
      ...(next ?? current),
      stream: result.stream ?? '',
      streamOmitted: false,
    }
  }
  return next
}

/** Saved tool output reads are demand-driven (only mounted rows ask), capped at
 *  four, deduplicated per thread/block, and folded into each thread at most once
 *  per animation frame. A completion never crosses a replaced session or
 *  environment, and always applies to the freshest transcript state. */
export class ToolOutputHydrator {
  private readonly reads = new DeferredReads(4)
  private readonly entries = new Map<string, Entry>()
  /** Quiet reads that already failed in this session, by entry key: a row remounting must not fetch again. */
  private readonly quietFailed = new Map<string, { session: unknown; environment: unknown }>()
  private pending = new Map<ThreadId, Completion[]>()
  private frameCancel: (() => void) | undefined

  constructor(private readonly deps: ToolOutputHydrationDeps) {}

  hydrate(threadId: ThreadId, block: HydrateToolBlock, options?: { quiet?: boolean }): Promise<void> {
    if (!block.outputOmitted && !block.streamOmitted) return Promise.resolve()
    if (!this.deps.open(threadId)) return Promise.resolve()
    const session = this.deps.session(threadId)
    const environment = this.deps.environment()
    const key = entryKey(threadId, block.call.id, block.seq)
    const failed = this.quietFailed.get(key)
    if (failed && failed.session === session && failed.environment === environment) {
      // Once per call for a quiet read. A reader who opens the result still gets a fresh read, with its error.
      if (options?.quiet) return Promise.resolve()
      this.quietFailed.delete(key)
    }
    const existing = this.entries.get(key)
    if (existing) {
      if (existing.session === session && existing.environment === environment) {
        if (block.streamOmitted) existing.wantStream = true
        if (!options?.quiet) existing.quiet = false
        return existing.promise
      }
      // A reopened or replaced thread must not join the old session's read.
      this.finish(existing)
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    const entry: Entry = {
      key,
      threadId,
      callId: block.call.id,
      seq: block.seq,
      session,
      environment,
      wantStream: !!block.streamOmitted,
      quiet: !!options?.quiet,
      done: false,
      resolve,
      promise,
    }
    this.entries.set(key, entry)
    void this.reads.run(() => this.execute(entry))
    return promise
  }

  private finish(entry: Entry) {
    if (entry.done) return
    entry.done = true
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
    entry.resolve()
  }

  private async execute(entry: Entry) {
    const valid = () => !entry.done
      && entry.environment === this.deps.environment()
      && entry.session === this.deps.session(entry.threadId)
    if (!valid()) { this.finish(entry); return }
    const open = this.deps.open(entry.threadId)
    if (!open) { this.finish(entry); return }
    const current = findBlock(open.blocks, entry.callId, entry.seq)
    if (!current || (!current.outputOmitted && !current.streamOmitted)) { this.finish(entry); return }
    const includeStream = entry.wantStream || !!current.streamOmitted
    let result: ThreadsToolOutputResult
    try {
      result = await this.deps.fetch(entry.threadId, current, open.lastSeq, includeStream)
    } catch (error) {
      const current = entry.environment === this.deps.environment() && entry.session === this.deps.session(entry.threadId)
      if (current && entry.quiet) {
        this.quietFailed.set(entry.key, { session: entry.session, environment: entry.environment })
        while (this.quietFailed.size > 512) this.quietFailed.delete(this.quietFailed.keys().next().value!)
      }
      this.finish(entry)
      if (current && !entry.quiet) this.deps.report(error)
      return
    }
    if (!valid()) { this.finish(entry); return }
    let list = this.pending.get(entry.threadId)
    if (!list) this.pending.set(entry.threadId, list = [])
    list.push({ entry, result, requestedStream: includeStream })
    this.schedule()
  }

  private schedule() {
    if (this.frameCancel) return
    let active = true
    let cancel: (() => void) | undefined
    const run = () => {
      if (!active) return
      active = false
      this.frameCancel = undefined
      cancel?.()
      this.flush()
    }
    cancel = this.deps.scheduleFrame(run)
    if (active) this.frameCancel = () => { active = false; cancel?.() }
    else cancel?.()
  }

  /** One scan, copy and publication per thread for all results finished since
   *  the previous frame. Unaffected threads are never touched. */
  flush() {
    if (this.frameCancel) {
      const cancel = this.frameCancel
      this.frameCancel = undefined
      cancel()
    }
    if (!this.pending.size) return
    const pending = this.pending
    this.pending = new Map()
    const environment = this.deps.environment()
    for (const [threadId, completions] of pending) {
      const session = this.deps.session(threadId)
      const open = this.deps.open(threadId)
      if (!open) {
        for (const completion of completions) this.finish(completion.entry)
        continue
      }
      const byBlock = new Map<string, Completion[]>()
      for (const completion of completions) {
        if (completion.entry.environment !== environment || completion.entry.session !== session) continue
        const key = blockKey(completion.entry.callId, completion.entry.seq)
        let list = byBlock.get(key)
        if (!list) byBlock.set(key, list = [])
        list.push(completion)
      }
      let blocks: Block[] | undefined
      const followups: HydrateToolBlock[] = []
      if (byBlock.size) {
        for (let index = 0; index < open.blocks.length; index++) {
          const block = open.blocks[index]!
          if (block.kind !== 'tool') continue
          const matched = byBlock.get(blockKey(block.call.id, block.seq))
          if (!matched) continue
          let current = block
          let touched = false
          let needsStream = false
          for (const completion of matched) {
            const next = applyResult(current, completion.result, completion.requestedStream)
            if (next) { current = next; touched = true }
            if (!completion.requestedStream && current.streamOmitted) needsStream = true
          }
          if (touched) {
            blocks ??= open.blocks.slice()
            blocks[index] = current
          }
          if (current.streamOmitted && needsStream) followups.push(current)
        }
      }
      for (const completion of completions) this.finish(completion.entry)
      if (blocks) this.deps.setOpen(threadId, { ...open, blocks })
      if (followups.length && this.deps.environment() === environment && this.deps.session(threadId) === session) {
        for (const block of followups) {
          const latest = this.deps.open(threadId)
          if (!latest) break
          const current = findBlock(latest.blocks, block.call.id, block.seq)
          if (current?.streamOmitted) this.hydrate(threadId, current)
        }
      }
    }
  }
}
