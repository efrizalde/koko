/**
 * Dictation core shared by the desktop and mobile composers.
 *
 * This module is deliberately capture-free: it owns the decisions that must
 * behave identically on every platform (where audio may go, how a long
 * recording is split and joined, how a transcript lands in an existing
 * draft, and how the personal dictionary and filler removal rewrite text).
 * Microphone capture, speech models, and provider transports plug into
 * these rules; they do not get to invent their own.
 *
 * Privacy invariant: nothing is recorded or sent until the user has picked
 * a transcription destination, audio goes only to that destination, and a
 * failure never silently reroutes audio anywhere else. Failover follows
 * only a chain the user configured themselves.
 */

/** Where transcribed audio may go. Chosen by the user, never defaulted. */
export type DictationDestination =
  /** Speech recognition on this device; audio never leaves it. */
  | { kind: "on-device" }
  /** A paired machine the user picked; audio is discarded after transcription. */
  | { kind: "paired-machine"; machineId: string }
  /** A cloud provider the user configured with their own key. */
  | { kind: "cloud"; providerId: string };

export interface DictationSettings {
  /** Per-device off switch. Turning dictation off keeps the chosen destination. */
  enabled: boolean;
  /** The destination the user picked, or null before first-use setup. */
  destination: DictationDestination | null;
  /**
   * Ordered destinations the user explicitly configured as fallbacks.
   * Empty (the default) means a failure stops dictation; audio is never
   * rerouted to a destination that is not on this list.
   */
  failoverChain: readonly DictationDestination[];
}

export type DictationGate =
  | { ready: true; destination: DictationDestination }
  | { ready: false; reason: "disabled" | "no-destination" };

/**
 * Whether dictation may start at all. Recording is blocked, not merely
 * discouraged, until a destination exists: the microphone control routes
 * to setup instead of capturing audio with nowhere disclosed to send it.
 */
export function dictationGate(settings: DictationSettings): DictationGate {
  if (!settings.enabled) return { ready: false, reason: "disabled" };
  if (!settings.destination) return { ready: false, reason: "no-destination" };
  return { ready: true, destination: settings.destination };
}

function destinationKey(destination: DictationDestination): string {
  switch (destination.kind) {
    case "on-device":
      return "on-device";
    case "paired-machine":
      return `paired-machine:${destination.machineId}`;
    case "cloud":
      return `cloud:${destination.providerId}`;
  }
}

/**
 * The next destination after `failed` fails, or null when dictation must
 * stop and tell the user. Only the user's own configured chain is walked,
 * in order, skipping destinations already tried; there is no built-in
 * fallback of any kind.
 */
export function nextFailoverDestination(
  settings: DictationSettings,
  failed: DictationDestination,
  alreadyTried: readonly DictationDestination[] = [],
): DictationDestination | null {
  const tried = new Set([failed, ...alreadyTried].map(destinationKey));
  for (const candidate of settings.failoverChain) {
    if (!tried.has(destinationKey(candidate))) return candidate;
  }
  return null;
}

/** Default per-request clip bound for providers that cap one request. */
export const DEFAULT_CLIP_CAP_MS = 120_000;

export interface DictationClip {
  index: number;
  startMs: number;
  endMs: number;
}

/**
 * Split a recording of any length into bounded clips. There is no
 * arbitrary recording-length cap: a long recording simply plans more
 * clips, each at most `clipCapMs`, covering the whole span in order.
 */
export function planClips(durationMs: number, clipCapMs: number = DEFAULT_CLIP_CAP_MS): DictationClip[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const cap = Number.isFinite(clipCapMs) && clipCapMs > 0 ? clipCapMs : DEFAULT_CLIP_CAP_MS;
  const clips: DictationClip[] = [];
  for (let startMs = 0; startMs < durationMs; startMs += cap) {
    clips.push({ index: clips.length, startMs, endMs: Math.min(durationMs, startMs + cap) });
  }
  return clips;
}

export type ClipTranscription =
  | { status: "done"; text: string }
  /** Cancelled or superseded mid-transcription: nothing is inserted. */
  | { status: "cancelled" }
  /**
   * A clip failed. `completedText` is what earlier clips produced, kept so
   * the caller can offer the partial transcript instead of discarding real
   * speech; it is never inserted silently as if it were the whole thing.
   */
  | { status: "failed"; clipIndex: number; completedText: string; error: unknown };

/**
 * Transcribe clips sequentially and join them in recording order into one
 * transcript. Cancellation is checked before every clip and after every
 * await, so cancelling between clips abandons the rest and inserts
 * nothing. The split stays invisible in the joined text.
 */
export async function transcribeClips(
  clips: readonly DictationClip[],
  transcribe: (clip: DictationClip) => Promise<string>,
  signal?: { readonly aborted: boolean },
): Promise<ClipTranscription> {
  const parts: string[] = [];
  for (const clip of clips) {
    if (signal?.aborted) return { status: "cancelled" };
    let text: string;
    try {
      text = await transcribe(clip);
    } catch (error) {
      if (signal?.aborted) return { status: "cancelled" };
      return { status: "failed", clipIndex: clip.index, completedText: joinClipTexts(parts), error };
    }
    if (signal?.aborted) return { status: "cancelled" };
    parts.push(text);
  }
  return { status: "done", text: joinClipTexts(parts) };
}

/** Join per-clip transcripts with single spaces, dropping empty clips. */
export function joinClipTexts(parts: readonly string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join(" ");
}

/**
 * Resample captured audio up to the recognizer's rate (Bluetooth headsets
 * often capture at 8 kHz; recognizers want 16 kHz). `phase` carries the
 * fractional read position across blocks so block boundaries do not click
 * or drift: pass the returned phase into the next block.
 */
export function resampleLinear(
  samples: ArrayLike<number>,
  fromRate: number,
  toRate: number,
  phase = 0,
): { samples: Float32Array; phase: number } {
  if (samples.length === 0 || fromRate <= 0 || toRate <= 0) {
    return { samples: new Float32Array(0), phase };
  }
  if (fromRate === toRate) return { samples: Float32Array.from(samples), phase: 0 };
  const step = fromRate / toRate;
  const out: number[] = [];
  let position = phase;
  while (position < samples.length - 1) {
    const base = Math.floor(position);
    const fraction = position - base;
    out.push(samples[base] * (1 - fraction) + samples[base + 1] * fraction);
    position += step;
  }
  return { samples: Float32Array.from(out), phase: position - (samples.length - 1) };
}

export interface DictionaryEntry {
  /** The term as it should appear in the transcript. */
  term: string;
  /** Misheard-as variants that should be rewritten to `term`. */
  aliases: readonly string[];
}

/** Combined cap across the personal and project dictionaries. */
export const MAX_DICTIONARY_ENTRIES = 500;

/**
 * Merge the personal and project dictionaries. Project entries win: on a
 * term or alias collision the project spelling replaces the personal one.
 * The combined cap truncates personal entries first, never project ones
 * that fit on their own.
 */
export function mergeDictionaries(
  personal: readonly DictionaryEntry[],
  project: readonly DictionaryEntry[],
  cap: number = MAX_DICTIONARY_ENTRIES,
): DictionaryEntry[] {
  const claimed = new Set<string>();
  const merged: DictionaryEntry[] = [];
  for (const entry of [...project, ...personal]) {
    const term = entry.term.trim();
    if (!term) continue;
    const keys = [term, ...entry.aliases].map((value) => value.trim().toLowerCase()).filter(Boolean);
    if (keys.some((key) => claimed.has(key))) continue;
    for (const key of keys) claimed.add(key);
    merged.push({ term, aliases: entry.aliases.map((alias) => alias.trim()).filter(Boolean) });
    if (merged.length >= cap) break;
  }
  return merged;
}

/**
 * Recognition bias hints: dictionary terms only. Sentences from recent
 * transcripts are never used as hints, so a pause cannot replay earlier
 * dictation into the current transcript.
 */
export function dictionaryHotwords(entries: readonly DictionaryEntry[]): string[] {
  return entries.map((entry) => entry.term);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rewrite misheard-as aliases to their dictionary terms. Matching is
 * case-insensitive and word-bounded with Unicode word characters, so an
 * alias inside a longer word is left alone.
 */
export function applyDictionary(text: string, entries: readonly DictionaryEntry[]): string {
  let result = text;
  for (const entry of entries) {
    for (const alias of entry.aliases) {
      if (!alias || alias.toLowerCase() === entry.term.toLowerCase()) continue;
      const pattern = new RegExp(
        `(?<![\\p{L}\\p{M}\\p{N}_])${escapeRegExp(alias)}(?![\\p{L}\\p{M}\\p{N}_])`,
        "giu",
      );
      // A function replacement keeps the term literal: a spelling like
      // "Bada$$" must not collapse to "Bada$" through replacement patterns.
      result = result.replace(pattern, () => entry.term);
    }
  }
  return result;
}

const FILLERS = ["um", "uh", "erm", "hmm", "mm", "uh-huh", "um-hum"];

/**
 * Remove spoken hesitations. Combining marks count as word characters, so
 * a name written with a decomposed accent keeps its ending instead of
 * losing it to a phantom filler. Real words that merely contain a filler
 * are untouched.
 */
export function removeFillers(text: string): string {
  let result = text;
  for (const filler of FILLERS) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{M}\\p{N}_])${escapeRegExp(filler)}(?![\\p{L}\\p{M}\\p{N}_])[,.]?`,
      "giu",
    );
    result = result.replace(pattern, "");
  }
  return result
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([,.!?;:])/g, "$1")
    .replace(/^\s+/, "")
    .replace(/\s+$/, "");
}

/**
 * Pick the text a dictation inserts: the cleaned transcript normally, the
 * raw transcript when the user skips cleanup for this dictation or when
 * cleanup produced nothing. The raw text stays one tap away either way.
 */
export function chooseTranscript(raw: string, cleaned: string | null, skipCleanup: boolean): string {
  if (skipCleanup || !cleaned || !cleaned.trim()) return raw;
  return cleaned;
}

// Scripts whose words are separated by spaces. Bengali, Devanagari, and
// Arabic-script languages (Arabic, Urdu, Persian) all separate words, so a
// transcript dictated after a word in any of them must not glue onto it.
const WORD_SEPARATED = /[\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}\p{Script=Latin}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Armenian}\p{Script=Georgian}]/u;
// Han, Hiragana, and Katakana do not separate words with spaces.
const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
// Sentence-ending marks that end a word: the Hindi/Bangla danda and double
// danda, and the Arabic question mark, comma, and semicolon plus the Urdu
// full stop.
const WORD_END_PUNCTUATION = new Set(["।", "॥", "؟", "،", "؛", "۔", ".", "!", "?", ",", ";", ":"]);
const OPENING_PUNCTUATION = new Set(["(", "[", "{", '"', "'"]);
const CLOSING_PUNCTUATION = new Set([")", "]", "}", "”", "’", ".", "!", "?", ",", ";", ":", "%"]);
// Guillemets open in one language and close in another («mot» in French,
// »Wort« in German), and the high curly quotes do the same (“hello” in
// English, „Wort“ in German), so their direction cannot come from the
// glyph alone. The low quotes „ and ‚ always open, never close. An
// ellipsis attaches to the word before it and ends that word.
const GUILLEMETS = new Set(["«", "»", "‹", "›"]);
const HIGH_QUOTES = new Set(["“", "‘"]);
const LOW_OPENING_QUOTES = new Set(["„", "‚"]);
const ELLIPSIS = "…";
// A no-break space (including the narrow one French typography uses)
// between a quote mark and its word counts as hugging that word; a
// regular space is spacing, not hugging.
const NO_BREAK_SPACES = new Set(["\u00a0", "\u202f", "\u2007"]);

export type DictationLanguageMode = "automatic" | "spaced" | "unspaced";

// Quote marks and the ellipsis also earn a space on their outer side
// (after a closing mark, before an opening one); brackets and other
// closing punctuation keep the spacing they already had.
type MarkDirection = "opening" | "closing" | "opening-quote" | "closing-quote" | "ambiguous" | null;

function firstChar(text: string): string {
  return [...text][0] ?? "";
}

function lastChar(text: string): string {
  return [...text].at(-1) ?? "";
}

function isWordChar(char: string): boolean {
  return /[\p{L}\p{M}\p{N}_]/u.test(char);
}

/**
 * Whether the text before a mark hugs it: a word (or its closing
 * punctuation) directly against the mark, or set off only by a
 * no-break space.
 */
function hugsLeft(context: string): boolean {
  const chars = [...context];
  const last = chars.at(-1) ?? "";
  const neighbour = NO_BREAK_SPACES.has(last) ? (chars.at(-2) ?? "") : last;
  return (
    isWordChar(neighbour) ||
    CLOSING_PUNCTUATION.has(neighbour) ||
    WORD_END_PUNCTUATION.has(neighbour) ||
    neighbour === ELLIPSIS
  );
}

/**
 * Whether the text after a mark hugs it, mirroring `hugsLeft`.
 */
function hugsRight(context: string): boolean {
  const chars = [...context];
  const first = chars[0] ?? "";
  const neighbour = NO_BREAK_SPACES.has(first) ? (chars[1] ?? "") : first;
  return (
    isWordChar(neighbour) ||
    OPENING_PUNCTUATION.has(neighbour) ||
    LOW_OPENING_QUOTES.has(neighbour)
  );
}

/**
 * The direction of the mark between two pieces of its own text. A
 * guillemet or high quote that hugs a word on one side only opens or
 * closes accordingly; one that hugs both sides or neither (spaced on
 * both sides, for example) is ambiguous and must not be guessed.
 */
function contextualDirection(mark: string, leftContext: string, rightContext: string): MarkDirection {
  if (LOW_OPENING_QUOTES.has(mark)) return "opening-quote";
  if (GUILLEMETS.has(mark) || HIGH_QUOTES.has(mark)) {
    const left = hugsLeft(leftContext);
    const right = hugsRight(rightContext);
    if (left && !right) return "closing-quote";
    if (right && !left) return "opening-quote";
    return "ambiguous";
  }
  if (OPENING_PUNCTUATION.has(mark)) return "opening";
  if (mark === "”" || mark === "’" || mark === ELLIPSIS) return "closing-quote";
  if (CLOSING_PUNCTUATION.has(mark)) return "closing";
  return null;
}

/**
 * The direction a mark takes with no surrounding text to judge by, for
 * the pairwise check below: the French and English defaults. Insertion
 * itself always has context and never falls back to this guess.
 */
function defaultDirection(mark: string): MarkDirection {
  if (mark === "«" || mark === "‹") return "opening-quote";
  if (mark === "»" || mark === "›") return "closing-quote";
  if (HIGH_QUOTES.has(mark)) return "opening-quote";
  return contextualDirection(mark, "", "");
}

function boundaryNeedsSpace(
  leftText: string,
  rightText: string,
  leftDirection: MarkDirection,
  rightDirection: MarkDirection,
  mode: DictationLanguageMode,
): boolean {
  const left = lastChar(leftText);
  const right = firstChar(rightText);
  if (!left || !right) return false;
  if (/\s/u.test(left) || /\s/u.test(right)) return false;
  // An ambiguous quote mark is left as dictated: no space is added
  // against it rather than guessing which way it points.
  if (leftDirection === "ambiguous" || rightDirection === "ambiguous") return false;
  if (leftDirection === "opening" || leftDirection === "opening-quote") return false;
  if (rightDirection === "closing" || rightDirection === "closing-quote") return false;
  if (WORD_END_PUNCTUATION.has(left)) return true;
  // A closing mark (a closing guillemet or quote, an ellipsis) ends its
  // word, and an opening mark takes a space before it, but neither
  // forces a space into a CJK boundary in automatic mode.
  if (leftDirection === "closing-quote") return mode === "spaced" || !NO_SPACE_SCRIPT.test(right);
  if (rightDirection === "opening-quote") return mode === "spaced" || !NO_SPACE_SCRIPT.test(left);
  if (mode === "spaced") return true;
  if (mode === "unspaced") return false;
  if (NO_SPACE_SCRIPT.test(left) || NO_SPACE_SCRIPT.test(right)) return false;
  return WORD_SEPARATED.test(left) || WORD_SEPARATED.test(right);
}

/**
 * Whether a space belongs between two adjacent characters at an insertion
 * boundary. In automatic mode the scripts on both sides decide; an
 * explicit language choice overrides the script guess but never the
 * punctuation rules. With no surrounding text, guillemets and high
 * quotes take their French and English defaults; `insertTranscript`
 * judges them by which side hugs a word instead.
 */
export function needsSpaceBetween(
  left: string,
  right: string,
  mode: DictationLanguageMode = "automatic",
): boolean {
  return boundaryNeedsSpace(
    left,
    right,
    defaultDirection(lastChar(left)),
    defaultDirection(firstChar(right)),
    mode,
  );
}

export interface TranscriptInsertion {
  text: string;
  /** Cursor position after the inserted transcript. */
  cursor: number;
}

/**
 * Insert a transcript into an existing draft at the cursor. Existing draft
 * content is preserved verbatim on both sides; spacing is added only where
 * the boundary scripts call for it, so mixed-language drafts keep their
 * spacing and CJK drafts gain none. Quote marks at either boundary are
 * judged by which side of them hugs a word in their own text (the draft
 * for a mark already there, the transcript for a mark it brings), with a
 * no-break space counting as hugging; a mark spaced on both sides is
 * left as dictated.
 */
export function insertTranscript(
  draft: string,
  cursor: number,
  transcript: string,
  mode: DictationLanguageMode = "automatic",
): TranscriptInsertion {
  const at = Math.max(0, Math.min(cursor, draft.length));
  const text = transcript.trim();
  if (!text) return { text: draft, cursor: at };
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const beforeMark = lastChar(before);
  const textFirstMark = firstChar(text);
  const textLastMark = lastChar(text);
  const afterMark = firstChar(after);
  const lead = boundaryNeedsSpace(
    before,
    text,
    contextualDirection(beforeMark, before.slice(0, before.length - beforeMark.length), after),
    contextualDirection(textFirstMark, "", text.slice(textFirstMark.length)),
    mode,
  )
    ? " "
    : "";
  const trail = boundaryNeedsSpace(
    text,
    after,
    contextualDirection(textLastMark, text.slice(0, text.length - textLastMark.length), ""),
    contextualDirection(afterMark, before, after.slice(afterMark.length)),
    mode,
  )
    ? " "
    : "";
  const inserted = `${lead}${text}${trail}`;
  return { text: before + inserted + after, cursor: at + lead.length + text.length };
}

export type DictationPhase = "idle" | "preparing" | "recording" | "transcribing" | "failed";

export interface DictationSession {
  phase: DictationPhase;
  /** Send was pressed while recording: finish transcription, then submit. */
  pendingSend: boolean;
}

export const IDLE_DICTATION: DictationSession = { phase: "idle", pendingSend: false };

export type DictationEvent =
  | "start"
  | "prepared"
  | "stop"
  | "send"
  | "cancel"
  | "done"
  | "fail";

/**
 * The recording lifecycle both composers render. Cancel is idempotent and
 * discards from any phase; Send while recording finishes transcription
 * first and only then submits; dictation never sends on its own.
 */
export function dictationTransition(session: DictationSession, event: DictationEvent): DictationSession {
  switch (event) {
    case "cancel":
      return IDLE_DICTATION;
    case "start":
      return session.phase === "idle" || session.phase === "failed"
        ? { phase: "preparing", pendingSend: false }
        : session;
    case "prepared":
      return session.phase === "preparing" ? { phase: "recording", pendingSend: session.pendingSend } : session;
    case "stop":
      return session.phase === "recording" || session.phase === "preparing"
        ? { phase: "transcribing", pendingSend: session.pendingSend }
        : session;
    case "send":
      if (session.phase === "recording" || session.phase === "preparing") {
        return { phase: "transcribing", pendingSend: true };
      }
      return session.phase === "transcribing" ? { ...session, pendingSend: true } : session;
    case "done":
      return session.phase === "transcribing" ? IDLE_DICTATION : session;
    case "fail":
      return session.phase === "idle" ? session : { phase: "failed", pendingSend: false };
  }
}

export interface DictationComposerState {
  /** Where the level meter sits, or null when no recording is live. */
  meter: "above-editor" | null;
  /** Whether the draft editor accepts typing right now. */
  editorEditable: boolean;
}

/**
 * How the composer renders a dictation session. The level meter sits
 * above the editor and never replaces it, so the draft stays typable
 * while recording and while the transcript finishes. Pressing send is
 * the one lock: editing stops until the send settles and the session
 * returns to idle or failed.
 */
export function dictationComposerState(session: DictationSession): DictationComposerState {
  const live =
    session.phase === "preparing" || session.phase === "recording" || session.phase === "transcribing";
  return { meter: live ? "above-editor" : null, editorEditable: !session.pendingSend };
}

export interface DraftSelection {
  start: number;
  end: number;
}

/**
 * Merge a finished transcript into the draft as it stands now, at the
 * current selection. Text typed while recording is part of that draft
 * and is preserved verbatim; only the selected range is replaced, and
 * the selection lands collapsed after the transcript. One exception: a
 * selection covering the whole draft never replaces it. Selecting all
 * to copy a backup, then dictating, would silently wipe the unsent
 * draft, so the transcript is added at the end instead and every
 * original character stays. Appending is recoverable by editing;
 * replacing the whole draft is not.
 */
export function mergeDictatedTranscript(
  draft: string,
  selection: DraftSelection,
  transcript: string,
  mode: DictationLanguageMode = "automatic",
): { text: string; selection: DraftSelection } {
  const start = Math.max(0, Math.min(selection.start, draft.length));
  const end = Math.max(start, Math.min(selection.end, draft.length));
  if (draft.length > 0 && start === 0 && end === draft.length) {
    const appended = insertTranscript(draft, draft.length, transcript, mode);
    return { text: appended.text, selection: { start: appended.cursor, end: appended.cursor } };
  }
  const merged = insertTranscript(draft.slice(0, start) + draft.slice(end), start, transcript, mode);
  return { text: merged.text, selection: { start: merged.cursor, end: merged.cursor } };
}

/** A transcript that heard nothing: empty, or fillers only. */
export function isSilentTranscript(transcript: string | null | undefined): boolean {
  return !transcript || removeFillers(transcript) === "";
}

export type DictationOutcome =
  | { kind: "transcript"; text: string }
  | { kind: "silence" }
  | { kind: "failure"; message: string };

export function dictationOutcome(transcript: string | null | undefined): DictationOutcome {
  return isSilentTranscript(transcript) ? { kind: "silence" } : { kind: "transcript", text: transcript ?? "" };
}

export interface DictationNotice {
  tone: "quiet" | "error";
  message: string;
  /** Milliseconds before the notice clears itself, or null to stay. */
  autoClearMs: number | null;
  retry: boolean;
}

/** How long the quiet no-speech note stays before clearing itself. */
export const NO_SPEECH_NOTE_MS = 3000;

/**
 * The one notice every surface renders for a finished dictation: the
 * composer, the settings voice test, and text-field voice buttons all
 * show silence as the same quiet note that clears itself. A real
 * failure keeps the error state, stays until dismissed, and offers
 * retry. A transcript needs no notice.
 */
export function dictationNotice(outcome: DictationOutcome): DictationNotice | null {
  switch (outcome.kind) {
    case "transcript":
      return null;
    case "silence":
      return { tone: "quiet", message: "No speech heard", autoClearMs: NO_SPEECH_NOTE_MS, retry: false };
    case "failure":
      return { tone: "error", message: outcome.message, autoClearMs: null, retry: true };
  }
}

export interface VoiceRange {
  start: number;
  end: number;
}

/**
 * Rebase a deferred partial transcript onto manual edits. The partial
 * replaces only the range the previous partial published, shifted by
 * edits outside that range, so typed text before or after the voice
 * range survives. An edit inside the published range, or edits on both
 * sides at once, returns null: the partial is deferred rather than
 * published over what the user typed.
 */
export function rebasePartial(
  publishedDraft: string,
  voiceRange: VoiceRange,
  currentDraft: string,
  nextPartial: string,
): { text: string; voiceRange: VoiceRange } | null {
  const start = Math.max(0, Math.min(voiceRange.start, publishedDraft.length));
  const end = Math.max(start, Math.min(voiceRange.end, publishedDraft.length));
  let prefix = 0;
  while (
    prefix < publishedDraft.length &&
    prefix < currentDraft.length &&
    publishedDraft[prefix] === currentDraft[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < publishedDraft.length - prefix &&
    suffix < currentDraft.length - prefix &&
    publishedDraft[publishedDraft.length - 1 - suffix] === currentDraft[currentDraft.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const editStart = prefix;
  const editEnd = publishedDraft.length - suffix;
  if (editStart < end && editEnd > start) return null;
  const delta = currentDraft.length - publishedDraft.length;
  const shifted = editEnd <= start ? start + delta : start;
  if (currentDraft.slice(shifted, shifted + (end - start)) !== publishedDraft.slice(start, end)) {
    return null;
  }
  const text = currentDraft.slice(0, shifted) + nextPartial + currentDraft.slice(shifted + (end - start));
  return { text, voiceRange: { start: shifted, end: shifted + nextPartial.length } };
}

/**
 * Redact a synced voice credential from an error shown to the user,
 * in both its raw and URL-encoded forms. Startup and microphone
 * errors can echo the credential back; the shown text never does.
 */
export function redactVoiceCredential(text: string, credential: string | null | undefined): string {
  if (!credential) return text;
  let result = text.split(credential).join("[redacted]");
  const encoded = encodeURIComponent(credential);
  if (encoded !== credential) result = result.split(encoded).join("[redacted]");
  return result;
}

/** Peak amplitude at or below this counts as silence, not speech. */
export const SILENCE_PEAK = 0.01;

export interface DictationRecognizer {
  connect(): Promise<void>;
  sendAudio(chunk: Float32Array): void;
  /** Finish and resolve with the final transcript. */
  finish(): Promise<string>;
  cancel(): void;
}

export interface DictationControllerOptions {
  recognizer: DictationRecognizer;
  /** Synced voice credential to keep out of shown errors. */
  credential?: string;
  /**
   * Loader for the speaker filter the user chose. Capture fails when
   * it cannot load; audio is never sent unfiltered instead.
   */
  speakerFilter?: () => Promise<(chunk: Float32Array) => Float32Array>;
  /** Clock for partial throttling, injectable for tests. */
  now?: () => number;
  /** Minimum gap between unstable partial publications. */
  partialThrottleMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The dictation controller both composers drive. Capture starts before
 * recognition finishes connecting: audio spoken meanwhile is buffered
 * and delivered in order once ready, and stopping early still delivers
 * it or surfaces the connection failure through the stop result. A
 * silent take ends at once without waiting for the connection. Voiced
 * audio is retained after a recognition failure so retry replays it
 * without reopening the microphone; silent takes, explicit cancel, and
 * microphone errors retain nothing.
 */
export class DictationController {
  session: DictationSession = IDLE_DICTATION;
  private readonly recognizer: DictationRecognizer;
  private readonly credential?: string;
  private readonly speakerFilter?: DictationControllerOptions["speakerFilter"];
  private readonly now: () => number;
  private readonly partialThrottleMs: number;
  private filter: ((chunk: Float32Array) => Float32Array) | null = null;
  private connecting: Promise<void> | null = null;
  private connected = false;
  private connectionError: unknown = null;
  private buffered: Float32Array[] = [];
  private retained: Float32Array[] = [];
  private voiced = false;
  private cancelled = false;
  private lastPartialAt = Number.NEGATIVE_INFINITY;
  private deferredPartial: string | null = null;

  constructor(options: DictationControllerOptions) {
    this.recognizer = options.recognizer;
    this.credential = options.credential;
    this.speakerFilter = options.speakerFilter;
    this.now = options.now ?? Date.now;
    this.partialThrottleMs = options.partialThrottleMs ?? 400;
  }

  /** Whether voiced audio is kept for a retry replay. */
  get hasRetainedAudio(): boolean {
    return this.retained.length > 0;
  }

  composerState(): DictationComposerState {
    return dictationComposerState(this.session);
  }

  private shown(error: unknown): string {
    return redactVoiceCredential(errorMessage(error), this.credential);
  }

  private connect(): void {
    this.connected = false;
    this.connectionError = null;
    this.connecting = this.recognizer.connect().then(
      () => {
        this.connected = true;
        if (this.cancelled) return;
        this.session = dictationTransition(this.session, "prepared");
        const queued = this.buffered;
        this.buffered = [];
        for (const chunk of queued) this.recognizer.sendAudio(chunk);
      },
      (error: unknown) => {
        this.connectionError = error;
      },
    );
  }

  /**
   * Start capture. The chosen speaker filter loads first; when it
   * cannot, capture fails with a redacted error and nothing is sent.
   * Recognition connects in the background while audio buffers.
   */
  async start(): Promise<void> {
    this.cancelled = false;
    this.voiced = false;
    this.buffered = [];
    this.retained = [];
    this.deferredPartial = null;
    this.lastPartialAt = Number.NEGATIVE_INFINITY;
    this.session = dictationTransition(this.session, "start");
    if (this.speakerFilter) {
      try {
        this.filter = await this.speakerFilter();
      } catch (error) {
        this.session = dictationTransition(this.session, "fail");
        throw new Error(this.shown(error));
      }
    }
    if (this.cancelled) return;
    this.connect();
  }

  /** One captured block. Buffered in order until recognition is ready. */
  pushAudio(chunk: Float32Array): void {
    if (this.cancelled || this.session.phase === "idle" || this.session.phase === "failed") return;
    const filtered = this.filter ? this.filter(chunk) : chunk;
    if (filtered.some((sample) => Math.abs(sample) > SILENCE_PEAK)) this.voiced = true;
    this.retained.push(filtered);
    if (this.connected) this.recognizer.sendAudio(filtered);
    else this.buffered.push(filtered);
  }

  /** Send pressed: finish transcription, then submit once, locked. */
  pressSend(): void {
    this.session = dictationTransition(this.session, "send");
  }

  /**
   * Stop and settle. Silence resolves at once, without waiting for a
   * pending connection, and retains nothing. Voiced audio waits for
   * the connection, delivers what was buffered, and a connection or
   * recognition failure resolves as a failure outcome with the audio
   * retained for retry.
   */
  async stop(): Promise<DictationOutcome> {
    if (this.cancelled) return { kind: "silence" };
    if (this.session.phase === "recording" || this.session.phase === "preparing") {
      this.session = dictationTransition(this.session, "stop");
    }
    if (!this.voiced) {
      this.retained = [];
      this.buffered = [];
      this.recognizer.cancel();
      this.session = dictationTransition(this.session, "done");
      return { kind: "silence" };
    }
    if (this.connecting) await this.connecting;
    if (this.connectionError !== null) {
      const message = this.shown(this.connectionError);
      this.session = dictationTransition(this.session, "fail");
      return { kind: "failure", message };
    }
    try {
      const transcript = await this.recognizer.finish();
      const outcome = dictationOutcome(transcript);
      if (outcome.kind === "silence") this.retained = [];
      this.session = dictationTransition(this.session, "done");
      return outcome;
    } catch (error) {
      this.session = dictationTransition(this.session, "fail");
      return { kind: "failure", message: this.shown(error) };
    }
  }

  /**
   * Replay retained audio after a failure, without reopening the
   * microphone. With nothing retained this is a silent outcome.
   */
  async retry(): Promise<DictationOutcome> {
    if (this.retained.length === 0) return { kind: "silence" };
    this.cancelled = false;
    this.session = { phase: "transcribing", pendingSend: this.session.pendingSend };
    this.connect();
    if (this.connecting) await this.connecting;
    if (this.connectionError !== null) {
      const message = this.shown(this.connectionError);
      this.session = dictationTransition(this.session, "fail");
      return { kind: "failure", message };
    }
    for (const chunk of this.retained) this.recognizer.sendAudio(chunk);
    try {
      const outcome = dictationOutcome(await this.recognizer.finish());
      if (outcome.kind === "silence") this.retained = [];
      this.session = dictationTransition(this.session, "done");
      return outcome;
    } catch (error) {
      this.session = dictationTransition(this.session, "fail");
      return { kind: "failure", message: this.shown(error) };
    }
  }

  /** Explicit cancel discards the recording and only the recording. */
  cancel(): void {
    this.cancelled = true;
    this.buffered = [];
    this.retained = [];
    this.deferredPartial = null;
    this.recognizer.cancel();
    this.session = dictationTransition(this.session, "cancel");
  }

  /**
   * A microphone error retains nothing and shows redacted. Returns
   * the failure outcome to render.
   */
  microphoneError(error: unknown): DictationOutcome {
    this.retained = [];
    this.buffered = [];
    this.session = dictationTransition(this.session, "fail");
    return { kind: "failure", message: this.shown(error) };
  }

  /**
   * Offer a partial transcript for publication. Stable partials apply
   * immediately; unstable ones are throttled, with the latest deferred
   * for `flushDeferredPartial`. After cancellation a partial never
   * publishes again. Pair with `rebasePartial` so a deferred partial
   * lands around manual edits instead of over them.
   */
  offerPartial(text: string, stable: boolean): string | null {
    if (this.cancelled || this.session.phase === "idle" || this.session.phase === "failed") return null;
    if (stable || this.now() - this.lastPartialAt >= this.partialThrottleMs) {
      this.lastPartialAt = this.now();
      this.deferredPartial = null;
      return text;
    }
    this.deferredPartial = text;
    return null;
  }

  /** Publish the deferred partial once its throttle window passes. */
  flushDeferredPartial(): string | null {
    if (this.cancelled || this.deferredPartial === null) return null;
    if (this.now() - this.lastPartialAt < this.partialThrottleMs) return null;
    const text = this.deferredPartial;
    this.deferredPartial = null;
    this.lastPartialAt = this.now();
    return text;
  }
}
