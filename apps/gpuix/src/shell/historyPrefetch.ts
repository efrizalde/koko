import type { ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadsGetResult } from '../../../../packages/koko-client/src/types.ts'

/** A whole-turn page of a delegating turn measured 2.3–2.6 MB (thousands of
 * collapsed subagent tool rows); 1 MiB discarded exactly the pages that need it. */
export const HISTORY_PREFETCH_BYTES = 4 * 1024 * 1024

/** One unmounted older page per open session. A live event invalidates the
 * snapshot, so consuming it uses the normal demand-load replay barrier. */
export class HistoryPrefetch {
  private page?: { cursor: number; through: number; hidden: boolean; ready: Promise<ThreadsGetResult | null> }

  prime(base: ThreadState, load: (cursor: number, through: number) => Promise<ThreadsGetResult>) {
    const cursor = base.nextBeforeSeq
    if (!base.loaded || cursor == null || base.loadingEarlier) return
    if (this.page?.cursor === cursor && this.page.through === base.lastSeq) return
    this.page = {
      cursor, through: base.lastSeq, hidden: false,
      ready: load(cursor, base.lastSeq).then(page => Buffer.byteLength(JSON.stringify(page), 'utf8') <= HISTORY_PREFETCH_BYTES ? page : null).catch(() => null),
    }
  }

  take(base: ThreadState): Promise<ThreadsGetResult | null> | undefined {
    const page = this.page
    this.clear()
    return page && page.cursor === base.nextBeforeSeq && page.through === base.lastSeq ? page.ready : undefined
  }

  // Keep a running RPC available for a quick return, but release its result
  // as soon as it settles if the last pane is still away.
  hide() {
    const page = this.page
    if (!page || page.hidden) return
    page.hidden = true
    void page.ready.then(() => {
      if (this.page === page && page.hidden) this.clear()
    })
  }

  show() { if (this.page) this.page.hidden = false }

  clear() { this.page = undefined }
}
