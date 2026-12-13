// Quote and New chat from a long-pressed message (#290). Mobile has no text
// selection surface in the transcript, so the long-press menu acts on the
// whole message: Quote seeds this thread's composer with the attributed
// quote block, New chat seeds the new-chat composer and records the source
// on the draft so the created thread carries it (`Thread.quoted_from`).
// Nothing sends until the person sends it.
import { router } from "expo-router";
import { serializeQuoteText, type QuoteRole } from "../../../../packages/koko-client/src/quoteText";
import { isFreeChatProject } from "../../../../packages/koko-client/src/types";
import { seedComposerText, setDraft } from "./draft";
import { getState } from "./runtime";

/** Quote the whole message into this thread's composer, unsent. */
export function quoteMessage(threadId: string, text: string, role: QuoteRole) {
  seedComposerText(threadId, serializeQuoteText(text, role));
}

/** Start a new chat from the message: same project, quote seeded, source recorded. */
export function newChatFromMessage(threadId: string, seq: number, text: string, role: QuoteRole) {
  const source = getState().threads.find((thread) => thread.id === threadId);
  setDraft({
    ...(source && !isFreeChatProject(source.project_id) ? { projectId: source.project_id } : {}),
    quotedFrom: { thread_id: threadId, seq, role },
  });
  seedComposerText("new", serializeQuoteText(text, role));
  router.navigate("/");
}
