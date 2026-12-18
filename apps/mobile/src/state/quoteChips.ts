// Unsent quote chips on this phone, kept across launches in a document file
// like the prompt stash (`promptStash.ts`) and the staged-attachment
// manifests (`attachmentUploads.ts`): chips with their comments are too much
// for a keychain item, and they get the same on-device-only handling as the
// rest of the draft state. The format and restore rules live in
// `quoteChipsModel.ts`; this file only reads it back once, synchronously at
// import, so restored chips are in the store before any composer renders or
// seeds a new draft, and writes every change through.
import { File, Paths } from "expo-file-system";
import { AppState, Platform } from "react-native";
import {
  hydrateQuoteChips,
  parseQuoteChipsStore,
  serializeQuoteChipsStore,
  setQuoteChipsPersister,
  type QuoteChipDrafts,
} from "./quoteChipsModel";

const file = () => new File(Paths.document, "koko-quote-chips.json");

/** Comment typing coalesces for this long before it reaches the file. */
const COMMENT_WRITE_DELAY_MS = 300;

let started = false;
let pending: QuoteChipDrafts | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function write(drafts: QuoteChipDrafts) {
  try {
    const held = file();
    if (!Object.keys(drafts).length) {
      if (held.exists) held.delete();
      return;
    }
    if (!held.exists) held.create();
    held.writeSync(serializeQuoteChipsStore(drafts));
  } catch (error) {
    // The live chips still work without the file; only the restart copy is
    // lost. Message only, never chip content, like the transcript cache.
    console.warn(
      `[koko cache] quote chip storage failure: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

function flush() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  if (!pending) return;
  const drafts = pending;
  pending = null;
  write(drafts);
}

function persist(drafts: QuoteChipDrafts, urgency: "now" | "soon") {
  if (urgency === "now") {
    // Sending, removing, or clearing deletes the persisted copy at once, so
    // a kill right after cannot resurrect chips that already left the draft.
    pending = drafts;
    flush();
    return;
  }
  pending = drafts;
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(flush, COMMENT_WRITE_DELAY_MS);
}

/**
 * Restore the saved chips and start persisting changes. Runs once, at import;
 * the explicit call from the composer and the quote action keeps the module
 * (and its restore) in the bundle. A file this version cannot read, corrupt
 * or written by a newer app, is left exactly as found and nothing persists
 * over it this session: the chips work in memory, and a later launch (or the
 * newer app) retries the restore.
 */
export function ensureQuoteChipsPersistence() {
  if (started || Platform.OS === "web") return;
  started = true;
  let readable = true;
  try {
    const held = file();
    if (held.exists) {
      const read = parseQuoteChipsStore(held.textSync());
      if (read.status === "ok") hydrateQuoteChips(read.drafts);
      else if (read.status !== "empty") {
        readable = false;
        console.warn(`[koko cache] quote chips not restored: saved file is ${read.status}`);
      }
    }
  } catch (error) {
    readable = false;
    console.warn(
      `[koko cache] quote chips not restored: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
  if (!readable) return;
  setQuoteChipsPersister(persist);
  // A comment typed just before the app backgrounds still reaches the file
  // before the OS can kill the process.
  AppState.addEventListener("change", (next) => {
    if (next === "background" || next === "inactive") flush();
  });
}

ensureQuoteChipsPersistence();
