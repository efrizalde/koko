// Quote and New chat from a long-pressed message (#39, #290). The menu's
// Quote holds the whole message as a citation chip above this thread's
// composer (comment, remove, and jump back to the source on the chip), New
// chat holds the chip in the new-chat composer and records the source on
// the draft so the created thread carries it (`Thread.quoted_from`), and
// Quote part opens a sheet where a selection inside the message becomes
// the chip instead, in this thread, a new chat, or a side chat seeded with
// it. Nothing sends until the person sends it.
import { router } from "expo-router";
import { isFreeChatProject } from "../../../../packages/koko-client/src/types";
import { showToast } from "../ui/Toast";
import { setDraft } from "./draft";
import {
  addQuoteToDraft,
  makeQuoteChip,
  MAX_QUOTE_CHIPS,
  type QuoteSource,
} from "./quoteChipsModel";
import { ensureQuoteChipsPersistence } from "./quoteChips";
import { getState } from "./runtime";

function holdQuote(key: string, text: string, source: QuoteSource) {
  // Restored chips land before this one is added, so seeding a draft never
  // races the restore; the source's project rides along so a deleted source
  // can be told apart from one paged out of the thread list.
  ensureQuoteChipsPersistence();
  const origin = getState().threads.find((thread) => thread.id === source.threadId);
  const chip = makeQuoteChip(text, {
    ...source,
    ...(origin ? { projectId: origin.project_id } : {}),
  });
  if (!chip) return;
  const result = addQuoteToDraft(key, chip);
  if (result === "full") showToast(`A draft holds at most ${MAX_QUOTE_CHIPS} quotes. Remove one first.`);
  else if (result === "duplicate") showToast("That quote is already in the composer");
  else if (chip.truncated) showToast("Quote added, truncated to fit");
}

/** Quote the whole message into this thread's composer as a chip, unsent. */
export function quoteMessage(text: string, source: QuoteSource) {
  holdQuote(source.threadId, text, source);
}

/**
 * The message waiting in the Quote part sheet. It rides in memory, not in
 * route params: a reply can be long, and the sheet is one tap away.
 */
let pendingPart: { text: string; source: QuoteSource } | null = null;

export function pendingQuotePart(): { text: string; source: QuoteSource } | null {
  return pendingPart;
}

export function clearPendingQuotePart() {
  pendingPart = null;
}

/** Open the sheet that picks a part of this message to quote. */
export function openQuotePart(text: string, source: QuoteSource) {
  if (!text.trim()) return;
  pendingPart = { text, source };
  router.push("/quote-part");
}

/** Quote the selected part into this thread's composer as a chip, unsent. */
export function quotePart(selected: string, source: QuoteSource) {
  holdQuote(source.threadId, selected, source);
}

/**
 * Seed another thread's composer with the selected part as a chip, unsent:
 * a side chat started from the selection opens with the quote held above
 * its composer, still naming the message it came from (#39).
 */
export function quoteIntoThread(threadId: string, selected: string, source: QuoteSource) {
  holdQuote(threadId, selected, source);
}

/** Start a new chat from the selected part: same project, chip held, source recorded. */
export function newChatFromPart(selected: string, source: QuoteSource) {
  newChatFromMessage(selected, source);
}

/** Start a new chat from the message: same project, quote chip held, source recorded. */
export function newChatFromMessage(text: string, source: QuoteSource) {
  const origin = getState().threads.find((thread) => thread.id === source.threadId);
  setDraft({
    ...(origin && !isFreeChatProject(origin.project_id) ? { projectId: origin.project_id } : {}),
    quotedFrom: { thread_id: source.threadId, seq: source.seq, role: source.role },
  });
  holdQuote("new", text, source);
  router.navigate("/new-thread");
}
