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
      result = result.replace(pattern, entry.term);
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
const OPENING_PUNCTUATION = new Set(["(", "[", "{", "“", "‘", '"', "'"]);
const CLOSING_PUNCTUATION = new Set([")", "]", "}", "”", "’", ".", "!", "?", ",", ";", ":", "%"]);

export type DictationLanguageMode = "automatic" | "spaced" | "unspaced";

/**
 * Whether a space belongs between two adjacent characters at an insertion
 * boundary. In automatic mode the scripts on both sides decide; an
 * explicit language choice overrides the script guess but never the
 * punctuation rules.
 */
export function needsSpaceBetween(
  left: string,
  right: string,
  mode: DictationLanguageMode = "automatic",
): boolean {
  if (!left || !right) return false;
  if (/\s/u.test(left) || /\s/u.test(right)) return false;
  if (OPENING_PUNCTUATION.has(left)) return false;
  if (CLOSING_PUNCTUATION.has(right)) return false;
  if (WORD_END_PUNCTUATION.has(left)) return true;
  if (mode === "spaced") return true;
  if (mode === "unspaced") return false;
  if (NO_SPACE_SCRIPT.test(left) || NO_SPACE_SCRIPT.test(right)) return false;
  return WORD_SEPARATED.test(left) || WORD_SEPARATED.test(right);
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
 * spacing and CJK drafts gain none.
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
  const leftChar = [...before].at(-1) ?? "";
  const rightChar = [...after][0] ?? "";
  const lead = needsSpaceBetween(leftChar, [...text][0] ?? "", mode) ? " " : "";
  const trail = needsSpaceBetween([...text].at(-1) ?? "", rightChar, mode) ? " " : "";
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
