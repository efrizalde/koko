// Pinned messages (#282): the daemon owns the list; the thread snapshot
// folds `message_pin_updated` events, so menus and the pinned list read the
// same state the desktop shows.
import { isMessagePinned } from "../../../../packages/koko-client/src/messagePins.ts";
import type { MessagePin } from "./protocol";
import { rpc } from "./runtime";

export { isMessagePinned };
export {
  clearPinJump,
  jumpFallbackRowIndex,
  jumpTurnId,
  pendingPinJump,
  pinNeedsExpand,
  pinRowIndex,
  requestPinJump,
  subscribePinJump,
  type JumpTarget,
  type PinJumpRequest,
} from "./pinsModel";

export function setMessagePin(threadId: string, messageId: string, pinned: boolean): Promise<MessagePin[]> {
  return rpc("threads.pins.set", { thread_id: threadId, message_id: messageId, pinned });
}
