import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ForkLineage } from '../../../../packages/koko-client/src/types.ts'

// A page of recent replies can precede loading the marker. Keep paging until
// the direct fork appears, then stop before any copied conversation.
export function sideHistory(blocks: Block[], fork?: ForkLineage | null) {
  if (fork) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const marker = blocks[i]!
      if (marker.kind === 'forked' && marker.sourceThreadId === fork.thread_id && marker.sourceTurnId === fork.turn_id) {
        return { marker, blocks: blocks.slice(i + 1) }
      }
    }
  }
  return { marker: null, blocks }
}
