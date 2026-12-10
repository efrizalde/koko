// Edit from here (#252): rewind the thread to before an earlier message,
// then hand that message back to the composer for editing. The daemon does
// the rewind (conversation, and files when asked); this only carries the
// returned message into the composer with one line naming the outcome.
import { rewindOutcomeText } from '../../../../packages/koko-client/src/rewind.ts'
import type { ContentPart, ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import { requestEditFromHere } from '../composer/store.ts'
import { revertTo } from './store.ts'

export async function editFromHere(threadId: ThreadId, turnId: TurnId, restoreFiles: boolean, fallbackParts: ContentPart[]) {
  const result = await revertTo(threadId, turnId, restoreFiles)
  const parts = result.message?.parts ?? fallbackParts
  const outcome = rewindOutcomeText(result.files_restored ?? restoreFiles, result.conversation ?? 'forked')
  requestEditFromHere(threadId, { parts, outcome })
  return result
}
