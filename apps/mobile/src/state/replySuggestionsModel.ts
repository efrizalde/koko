// Local reply suggestions: short, distinct replies the reader can tap to edit
// or send themselves. Everything here is deterministic and on-device: no
// provider call, no network, no automated send. Suggestions are derived from
// the latest completed reply/questions and the thread's recent user messages;
// personalization stores only aggregate writing-style counts (never message
// text). All inputs are bounded so feed cards stay cheap.

export const MIN_REPLY_SUGGESTIONS = 2;
export const MAX_REPLY_SUGGESTIONS = 4;
export const MAX_SUGGESTION_CHARS = 64;
export const MAX_SCAN_BLOCKS = 48;
export const MAX_STYLE_SAMPLES = 8;
export const MAX_PROFILE_RECENT = 48;
export const MAX_PROFILE_PHRASES = 16;
export const MAX_STYLE_SAMPLE_CHARS = 400;
export const MAX_REPLY_CHARS = 4000;

export type ReplySuggestionLanguage = "en" | "id";
export type ReplySuggestionKind = "answer" | "follow_up";
export type ReplySuggestionCasing = "lower" | "sentence" | "upper";

export interface ReplySuggestionPart {
  type: string;
  text?: string;
  kind?: string;
}

export interface ReplySuggestionBlock {
  kind: string;
  id: string;
  seq?: number;
  text?: string;
  complete?: boolean;
  origin?: { kind?: string } | null;
  message?: { parts?: readonly ReplySuggestionPart[] } | null;
}

export interface ReplySuggestionInput {
  threadId?: string | null;
  title?: string | null;
  status?: string | null;
  lastSeq?: number | null;
  blocks?: readonly ReplySuggestionBlock[] | null;
  /** Latest agent reply when blocks are not available (list/feed previews). */
  reply?: string | null;
  /** Latest user message when blocks are not available. */
  userMessage?: string | null;
}

export interface ReplySuggestion {
  id: string;
  text: string;
  kind: ReplySuggestionKind;
}

export interface ReplySuggestionAnchor {
  threadId: string;
  lastSeq: number;
  tailKey: string;
}

export interface ReplySuggestionSet {
  anchor: ReplySuggestionAnchor;
  suggestions: ReplySuggestion[];
}

export interface ReplyStyleProfile {
  version: 1;
  samples: number;
  language: { en: number; id: number };
  casing: { lower: number; sentence: number; upper: number };
  terminalDot: number;
  terminalBare: number;
  words: number;
  short: number;
  emoji: number;
  /** Allowlisted short phrases the reader actually uses, with counts. Never raw text. */
  phrases: Record<string, number>;
  /** Recently counted sample keys, so the same message is never learned twice. */
  recent: string[];
  updatedAt: number;
}

export interface ReplySuggestionOptions {
  max?: number;
  personalization?: boolean;
  profile?: ReplyStyleProfile | null;
}

export interface ReplyContext {
  latestReply: string | null;
  latestUserMessage: string | null;
  assistantQuestion: string | null;
  recentUserMessages: string[];
  latestRole: "assistant" | "user" | null;
  streaming: boolean;
  title: string | null;
  lastSeq: number;
  tailKey: string;
}

export interface ReplySuggestionCurrent {
  threadId?: string | null;
  status?: string | null;
  lastSeq?: number | null;
  blocks?: readonly ReplySuggestionBlock[] | null;
  reply?: string | null;
  userMessage?: string | null;
}

const SUPPRESSED_STATUSES: Record<string, true> = {
  running: true,
  "awaiting-approval": true,
  archived: true,
};

type PhraseCategory = "affirmative" | "negative" | "defer";

const PHRASES: Record<string, { category: PhraseCategory; language: ReplySuggestionLanguage }> = {
  yes: { category: "affirmative", language: "en" },
  yep: { category: "affirmative", language: "en" },
  yeah: { category: "affirmative", language: "en" },
  ok: { category: "affirmative", language: "en" },
  okay: { category: "affirmative", language: "en" },
  sure: { category: "affirmative", language: "en" },
  "sounds good": { category: "affirmative", language: "en" },
  "looks good": { category: "affirmative", language: "en" },
  "go ahead": { category: "affirmative", language: "en" },
  "do it": { category: "affirmative", language: "en" },
  "please do": { category: "affirmative", language: "en" },
  "yes please": { category: "affirmative", language: "en" },
  continue: { category: "affirmative", language: "en" },
  "keep going": { category: "affirmative", language: "en" },
  no: { category: "negative", language: "en" },
  nope: { category: "negative", language: "en" },
  "not now": { category: "negative", language: "en" },
  "hold off": { category: "negative", language: "en" },
  stop: { category: "negative", language: "en" },
  "let me check": { category: "defer", language: "en" },
  "hold on": { category: "defer", language: "en" },
  wait: { category: "defer", language: "en" },
  later: { category: "defer", language: "en" },
  ya: { category: "affirmative", language: "id" },
  iya: { category: "affirmative", language: "id" },
  oke: { category: "affirmative", language: "id" },
  siap: { category: "affirmative", language: "id" },
  boleh: { category: "affirmative", language: "id" },
  gas: { category: "affirmative", language: "id" },
  lanjut: { category: "affirmative", language: "id" },
  silakan: { category: "affirmative", language: "id" },
  baik: { category: "affirmative", language: "id" },
  setuju: { category: "affirmative", language: "id" },
  tidak: { category: "negative", language: "id" },
  nggak: { category: "negative", language: "id" },
  gak: { category: "negative", language: "id" },
  jangan: { category: "negative", language: "id" },
  "jangan dulu": { category: "negative", language: "id" },
  belum: { category: "negative", language: "id" },
  "saya cek dulu": { category: "defer", language: "id" },
  sebentar: { category: "defer", language: "id" },
  tunggu: { category: "defer", language: "id" },
  "nanti dulu": { category: "defer", language: "id" },
  "coba dulu": { category: "defer", language: "id" },
};

const EN_WORDS = new Set([
  "the", "and", "to", "of", "in", "is", "it", "this", "that", "you", "i", "we", "can", "should",
  "would", "could", "please", "yes", "no", "all", "only", "fix", "change", "update", "run", "test",
  "tests", "check", "show", "file", "files", "done", "which", "what", "how", "why", "where", "when",
  "do", "does", "did", "not", "make", "add", "remove", "with", "for", "on", "at", "from", "sure",
  "thanks", "go", "ahead", "my", "your", "are", "was", "were", "have", "has", "be", "or", "if",
  "want", "need", "me", "use", "using", "now", "about", "into", "out", "looks", "sounds", "good", "ok",
]);

const ID_WORDS = new Set([
  "yang", "dan", "di", "ke", "dari", "untuk", "dengan", "ini", "itu", "saya", "aku", "kami", "kamu",
  "anda", "tidak", "nggak", "gak", "sudah", "belum", "bisa", "tolong", "jadi", "kalau", "kalo",
  "apa", "bagaimana", "gimana", "mana", "ya", "iya", "oke", "ok", "silakan", "coba", "buat", "ubah",
  "perbaiki", "jalankan", "tes", "semua", "hanya", "atau", "tapi", "karena", "mau", "ingin", "perlu",
  "harus", "ada", "apakah", "dong", "deh", "sih", "yuk", "aja", "saja", "boleh", "lanjut", "pakai",
  "gunakan", "pilih", "tampilkan", "kasih", "lihat", "dulu", "sebentar", "baik", "siap", "gas",
]);

const FALLBACK_CODE: Record<ReplySuggestionLanguage, readonly string[]> = {
  en: ["Show me the diff", "Thanks, looks good", "What's next?"],
  id: ["Tampilkan diff-nya", "Makasih, sudah bagus", "Lanjut apa lagi?"],
};

const FALLBACK_CHAT: Record<ReplySuggestionLanguage, readonly string[]> = {
  en: ["Tell me more", "Sounds good", "What do you suggest?"],
  id: ["Jelaskan lebih detail", "Oke, bagus", "Menurut kamu?"],
};

const FOLLOW_UPS = {
  testsFailed: {
    en: ["Fix the failing tests", "Show me the errors", "Run the tests again", "Show me the diff"],
    id: ["Perbaiki tes yang gagal", "Tampilkan error-nya", "Jalankan tes lagi", "Tampilkan diff-nya"],
  },
  testsPassed: {
    en: ["Show me the diff", "What changed?", "Commit this", "Thanks, looks good"],
    id: ["Tampilkan diff-nya", "Apa yang berubah?", "Commit perubahan ini", "Makasih, sudah bagus"],
  },
  pr: {
    en: ["Review the PR", "Check the CI status", "Fix the review comments", "Show me the diff"],
    id: ["Review PR-nya", "Cek status CI", "Perbaiki komentar review", "Tampilkan diff-nya"],
  },
  changed: {
    en: ["Show me the diff", "Commit this", "Run the tests", "Thanks, looks good"],
    id: ["Tampilkan diff-nya", "Commit perubahan ini", "Jalankan tes", "Makasih, sudah bagus"],
  },
  explained: {
    en: ["Explain that simpler", "Show me an example", "Go deeper"],
    id: ["Jelaskan lebih sederhana", "Kasih contoh", "Jelaskan lebih detail"],
  },
  wh: {
    en: ["You decide", "Show me the options first", "Let me check first"],
    id: ["Terserah kamu", "Kasih lihat opsinya dulu", "Saya cek dulu"],
  },
} as const;

const TEMPLATES: Record<
  ReplySuggestionLanguage,
  {
    affirmative: string;
    affirmativeShort: string;
    negative: string;
    negativeShort: string;
    defer: string;
    deferShort: string;
    either: string;
    eitherShort: string;
  }
> = {
  en: {
    affirmative: "Yes, go ahead",
    affirmativeShort: "Yes",
    negative: "No, not right now",
    negativeShort: "No",
    defer: "Let me check first",
    deferShort: "Let me check",
    either: "Either works for me",
    eitherShort: "Either works",
  },
  id: {
    affirmative: "Ya, lanjut",
    affirmativeShort: "Ya",
    negative: "Belum, tunggu dulu",
    negativeShort: "Tidak",
    defer: "Saya cek dulu",
    deferShort: "Cek dulu",
    either: "Dua-duanya oke",
    eitherShort: "Bebas",
  },
};

const SECRET_WORDS =
  "password|passcode|passphrase|secret|api[-_ ]?key|access[-_ ]?token|token|credential|private[-_ ]?key|otp|cvv|pin|seed phrase|recovery code|kata sandi|sandi|rahasia";
const PERMISSION_WORDS = "permission|permissions|access|scope|scopes|request";
const SENSITIVE_PROMPTS = [
  // Asking the reader to supply a secret.
  new RegExp(
    `\\b(?:enter|provide|paste|share|send|type|give|confirm|what(?:'s| is)|need|masukkan|berikan|kirim|bagikan|minta)\\b[^.!?]{0,60}\\b(?:${SECRET_WORDS})\\b`,
    "i",
  ),
  // Directly asking for a secret value.
  new RegExp(`\\b(?:what(?:'s| is)|where(?:'s| is)|which)\\b[^?]{0,60}\\b(?:${SECRET_WORDS})\\b[^?]{0,20}\\?`, "i"),
  // Asking to grant or change permissions/access.
  new RegExp(
    `\\b(?:grant|allow|permit|approve|authorize|enable|disable)\\b[^.!?]{0,50}\\b(?:${PERMISSION_WORDS})\\b`,
    "i",
  ),
  /\b(?:always[- ]?allow|allow always|access request|permission request)\b/i,
];

const UNSAFE_SUGGESTION =
  /\b(?:password|passcode|passphrase|secret|api[-_ ]?key|token|credential|private[-_ ]?key|otp|cvv|pin|seed phrase|recovery code|kata sandi|sandi|rahasia|permission|permissions|chmod|chown|sudo|allow always|always allow|grant access|approve|approval|auto[- ]?send|send automatically|kirim otomatis)\b/i;

const OPTION_VERB =
  /^(?:fix|update|use|run|add|remove|delete|show|change|keep|disable|enable|apply|create|write|check|continue|stop|retry|try|commit|open|merge|review|push|pull|set|make|move|rename|replace|implement|refactor|test|debug|revert|ignore|drop|leave|choose|pick|ask|wait|answer|reply|explain|summarize|suggest|switch|migrate|upgrade|downgrade|hold|skip|let|go|start|finish|complete|close|reopen|follow|match|align|simplify|clean|polish|document|format|lint|build|install|deploy|ship|release|bump|restore|reset|perbaiki|ubah|gunakan|pakai|jalankan|tambah|hapus|tampilkan|ganti|simpan|lanjut|hentikan|coba|buka|gabung|atur|buat|pindah|terapkan|cek|tunggu|tanya|pilih|jawab|balas|jelaskan|ringkas|biarkan|lewati|mulai|selesai|tutup)\b/i;

const DIRECT_QUESTION =
  /^(?:so |and |ok(?:ay)?[,\s]+)?(?:should|shall|do|does|did|can|could|would|will|is|are|was|were|have|has|may|might|what|which|where|when|who|whom|whose|why|how|apakah|boleh|bisakah|perlu|mau|ingin|harus|bisa|mana|kapan|siapa|bagaimana|gimana)\b/i;

const CONFIRM_CUE =
  /\b(?:let me know if|let me know whether|tell me if|confirm if|confirm whether|should i|shall i|want me to|need me to|would you like me to|if you want|if you'd like|if you would like|if you prefer|mau saya|ingin saya|kalau mau|jika mau)\b/i;

const YES_NO_START =
  /^(?:so |and |ok(?:ay)?[,\s]+)?(?:should|shall|do|does|did|can|could|would|will|is|are|was|were|have|has|may|might|am|ok(?:ay)? to)\b/i;

const YES_NO_ID_START = /^(?:apakah|boleh|bisakah|perlu|mau|ingin|harus|sudah|bisa)\b/i;

const WH_START =
  /^(?:so |and )?(?:what|which|where|when|who|whom|whose|why|how|apa|mana|kapan|siapa|mengapa|kenapa|bagaimana|gimana|yang mana)\b/i;

const CODE_CONTEXT =
  /\b(?:diff|patch|commit|branch|repo|repository|file|files|code|function|class|component|test|tests|testing|spec|specs|build|lint|typecheck|typescript|javascript|rust|python|swift|kotlin|android|ios|pr|pull request|merge request|mr|bug|fix|fixed|refactor|implement|implemented|api|endpoint|error|errors|stack trace|log|logs|readme|docs|documentation)\b|kode|berkas|perbaiki|diperbaiki|tes|pengujian|commit|jalankan|ubah|diubah|tambahkan|ditambahkan/i;

const TESTS_MENTIONED =
  /\b(?:test|tests|testing|spec|specs|test suite|jest|vitest|pytest|cargo test|npm test|lint|typecheck|build|ci)\b|tes|pengujian/i;
const TESTS_FAILED = /\b(?:fail|fails|failed|failing|failure|broken|error|errors|gagal)\b/i;
const TESTS_PASSED = /\b(?:pass|passed|passes|passing|green|succeed|succeeded|succeeds|all good|lulus)\b/i;
const CHANGE_WORDS =
  /\b(?:fixed|fix|updated|update|changed|change|modified|edited|implemented|added|removed|created|wrote|patched|refactored|renamed|replaced|migrated|done|completed|finished|resolved)\b|selesai|diperbaiki|diubah|ditambahkan|diperbarui|dibuat|dihapus/i;
const PR_MENTIONED = /\b(?:pull request|merge request|pr|mr)\b/i;
const EMOJI = /[\uD83C-\uD83E][\uDC00-\uDFFF]|[\u2600-\u27BF]/;

function clampCount(value: unknown, max = 1_000_000): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(Math.max(Math.floor(value), 0), max)
    : 0;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
}

function userTextOf(block: ReplySuggestionBlock): string {
  const parts = block.message?.parts;
  if (!Array.isArray(parts)) return "";
  const texts: string[] = [];
  for (const part of parts) {
    if (!part || part.type !== "text" || part.kind === "system_row") continue;
    if (typeof part.text === "string" && part.text.trim()) texts.push(part.text.trim());
  }
  return texts.join("\n").trim();
}

function limitText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function lastSentence(text: string): string {
  const collapsed = collapse(text);
  if (!collapsed) return "";
  const match = /(?:^|[.!?]\s+)([^.!?]{1,240}[.!?]?)$/.exec(collapsed);
  return (match ? match[1]! : collapsed.slice(-240)).trim();
}

function lastQuestionFromReply(reply: string): string | null {
  const prose = stripCodeFences(reply).replace(/`[^`\n]+`/g, " ");
  const collapsed = collapse(prose);
  if (!collapsed) return null;
  const questionMark = collapsed.lastIndexOf("?");
  if (questionMark >= 0) {
    const before = collapsed.slice(0, questionMark + 1);
    const windowStart = Math.max(0, before.length - 240);
    const tail = before.slice(windowStart);
    const boundary = Math.max(tail.lastIndexOf(". "), tail.lastIndexOf("! "), tail.lastIndexOf("? "));
    let sentence = (boundary >= 0 ? tail.slice(boundary + 2) : tail).trim();
    if (/^(?:or|atau)\b/i.test(sentence) && boundary >= 0) {
      const previousStart = Math.max(0, tail.lastIndexOf(". ", boundary - 2), tail.lastIndexOf("! ", boundary - 2));
      sentence = tail.slice(previousStart >= 0 ? previousStart + 2 : 0).trim();
    }
    return sentence.slice(-240) || null;
  }
  const tail = collapsed.slice(Math.max(0, collapsed.length - 260));
  const sentence = lastSentence(tail);
  if (!sentence) return null;
  if (DIRECT_QUESTION.test(sentence) || CONFIRM_CUE.test(sentence)) return sentence.slice(-240);
  return null;
}

export function isSensitivePrompt(text: string): boolean {
  if (!text) return false;
  const collapsed = collapse(text);
  return SENSITIVE_PROMPTS.some((pattern) => pattern.test(collapsed));
}

function detectReplyLanguage(text: string): ReplySuggestionLanguage | "unknown" {
  const tokens = text.toLowerCase().match(/[a-z]+/g);
  if (!tokens) return "unknown";
  let en = 0;
  let id = 0;
  for (const token of tokens) {
    if (EN_WORDS.has(token)) en++;
    if (ID_WORDS.has(token)) id++;
  }
  if (id > en) return "id";
  if (en > id) return "en";
  return "unknown";
}

function dominantProfileLanguage(profile: ReplyStyleProfile): ReplySuggestionLanguage | "unknown" {
  if (profile.samples <= 0) return "unknown";
  if (profile.language.id > profile.language.en) return "id";
  if (profile.language.en > profile.language.id) return "en";
  return "unknown";
}

function classifyCasing(text: string): ReplySuggestionCasing {
  const trimmed = text.trim();
  const first = trimmed.match(/[A-Za-z]/);
  if (!first) return "sentence";
  const letters = trimmed.match(/[A-Za-z]/g) ?? [];
  const hasLower = letters.some((letter) => letter >= "a" && letter <= "z");
  const hasUpper = letters.some((letter) => letter >= "A" && letter <= "Z");
  if (hasUpper && !hasLower && letters.length >= 2) return "upper";
  return first[0] >= "A" && first[0] <= "Z" ? "sentence" : "lower";
}

function endsTerminalPunctuation(text: string): boolean {
  return /[.!?]["')\]]*$/.test(text.trim());
}

function normalizedPhrase(text: string): string {
  return collapse(text.toLowerCase().replace(/[.!?,;:"'“”‘’]+$/g, ""));
}

function validStyleSample(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_STYLE_SAMPLE_CHARS) return null;
  if (trimmed.startsWith("/")) return null;
  if (trimmed.includes("```") || trimmed.includes("~~~")) return null;
  if (!/[A-Za-z]/.test(trimmed)) return null;
  return trimmed;
}

function sampleStats(text: string): {
  language: ReplySuggestionLanguage | "unknown";
  casing: ReplySuggestionCasing;
  terminalDot: boolean;
  words: number;
  short: boolean;
  emoji: boolean;
  phrase: string | null;
} {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  const phrase = words <= 4 ? normalizedPhrase(trimmed) : "";
  return {
    language: detectReplyLanguage(trimmed),
    casing: classifyCasing(trimmed),
    terminalDot: endsTerminalPunctuation(trimmed),
    words,
    short: words <= 4,
    emoji: EMOJI.test(trimmed),
    phrase: phrase && Object.prototype.hasOwnProperty.call(PHRASES, phrase) ? phrase : null,
  };
}

export function emptyReplyStyleProfile(): ReplyStyleProfile {
  return {
    version: 1,
    samples: 0,
    language: { en: 0, id: 0 },
    casing: { lower: 0, sentence: 0, upper: 0 },
    terminalDot: 0,
    terminalBare: 0,
    words: 0,
    short: 0,
    emoji: 0,
    phrases: {},
    recent: [],
    updatedAt: 0,
  };
}

/** Merge one user message into the aggregate style. Returns the same profile when skipped/duplicate. */
export function learnReplyStyleSample(
  profile: ReplyStyleProfile,
  text: string,
  key?: string | null,
  now = Date.now(),
): ReplyStyleProfile {
  const valid = validStyleSample(text);
  if (!valid) return profile;
  if (key && profile.recent.includes(key)) return profile;
  const stats = sampleStats(valid);
  const phrases = { ...profile.phrases };
  if (stats.phrase) phrases[stats.phrase] = (phrases[stats.phrase] ?? 0) + 1;
  const recent = key ? [...profile.recent, key].slice(-MAX_PROFILE_RECENT) : profile.recent;
  return {
    version: 1,
    samples: profile.samples + 1,
    language: {
      en: profile.language.en + (stats.language === "en" ? 1 : 0),
      id: profile.language.id + (stats.language === "id" ? 1 : 0),
    },
    casing: {
      lower: profile.casing.lower + (stats.casing === "lower" ? 1 : 0),
      sentence: profile.casing.sentence + (stats.casing === "sentence" ? 1 : 0),
      upper: profile.casing.upper + (stats.casing === "upper" ? 1 : 0),
    },
    terminalDot: profile.terminalDot + (stats.terminalDot ? 1 : 0),
    terminalBare: profile.terminalBare + (stats.terminalDot ? 0 : 1),
    words: profile.words + stats.words,
    short: profile.short + (stats.short ? 1 : 0),
    emoji: profile.emoji + (stats.emoji ? 1 : 0),
    phrases,
    recent,
    updatedAt: now,
  };
}

/** Learn from the recent user messages of a thread snapshot, bounded and deduplicated by block id. */
export function learnReplyStyleFromBlocks(
  profile: ReplyStyleProfile,
  threadId: string | null | undefined,
  blocks: readonly ReplySuggestionBlock[] | null | undefined,
  now = Date.now(),
): ReplyStyleProfile {
  if (!blocks || !blocks.length) return profile;
  const samples: { key: string; text: string }[] = [];
  const start = Math.max(0, blocks.length - MAX_SCAN_BLOCKS);
  for (let i = blocks.length - 1; i >= start && samples.length < MAX_STYLE_SAMPLES; i--) {
    const block = blocks[i]!;
    if (block.kind !== "user") continue;
    const text = userTextOf(block);
    if (!text) continue;
    samples.push({ key: `${threadId ?? ""}:${block.id}`, text });
  }
  samples.reverse();
  let next = profile;
  for (const sample of samples) next = learnReplyStyleSample(next, sample.text, sample.key, now);
  return next;
}

/** Parse a stored profile defensively: counts are clamped and only allowlisted phrases survive. */
export function parseReplyStyleProfile(value: unknown): ReplyStyleProfile {
  const empty = emptyReplyStyleProfile();
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const record = value as Record<string, unknown>;
  const rawLanguage = record.language;
  const language =
    rawLanguage && typeof rawLanguage === "object" && !Array.isArray(rawLanguage)
      ? (rawLanguage as Record<string, unknown>)
      : {};
  const rawCasing = record.casing;
  const casing =
    rawCasing && typeof rawCasing === "object" && !Array.isArray(rawCasing)
      ? (rawCasing as Record<string, unknown>)
      : {};
  const phrases: Record<string, number> = {};
  const rawPhrases = record.phrases;
  if (rawPhrases && typeof rawPhrases === "object" && !Array.isArray(rawPhrases)) {
    const entries = Object.entries(rawPhrases as Record<string, unknown>)
      .filter(
        (entry): entry is [string, number] =>
          Object.prototype.hasOwnProperty.call(PHRASES, entry[0]) &&
          typeof entry[1] === "number" &&
          Number.isFinite(entry[1]) &&
          entry[1] > 0,
      )
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_PROFILE_PHRASES);
    for (const [phrase, count] of entries) phrases[phrase] = clampCount(count, 100_000);
  }
  const recent: string[] = [];
  if (Array.isArray(record.recent)) {
    for (const key of record.recent) {
      if (typeof key !== "string" || !key || key.length > 120) continue;
      if (!recent.includes(key)) recent.push(key);
      if (recent.length >= MAX_PROFILE_RECENT) break;
    }
  }
  return {
    version: 1,
    samples: clampCount(record.samples),
    language: { en: clampCount(language.en), id: clampCount(language.id) },
    casing: {
      lower: clampCount(casing.lower),
      sentence: clampCount(casing.sentence),
      upper: clampCount(casing.upper),
    },
    terminalDot: clampCount(record.terminalDot),
    terminalBare: clampCount(record.terminalBare),
    words: clampCount(record.words),
    short: clampCount(record.short),
    emoji: clampCount(record.emoji),
    phrases,
    recent,
    updatedAt: clampCount(record.updatedAt, Number.MAX_SAFE_INTEGER),
  };
}

function anchorTailKey(
  lastBlock: ReplySuggestionBlock | null,
  reply: string | null,
  userMessage: string | null,
): string {
  const textKey = `${hashText(reply ?? "")}:${hashText(userMessage ?? "")}`;
  return lastBlock ? `${lastBlock.kind}:${lastBlock.id}:${textKey}` : `reply:${textKey}`;
}

export function extractReplyContext(input: ReplySuggestionInput): ReplyContext {
  const blocks = input.blocks ?? [];
  const hasBlocks = blocks.length > 0;
  let latestReply: string | null = null;
  let latestUserMessage: string | null = null;
  const recentUserMessages: string[] = [];
  let latestRole: "assistant" | "user" | null = null;
  let streaming = false;
  let latestAssistantSeen = false;

  if (hasBlocks) {
    const start = Math.max(0, blocks.length - MAX_SCAN_BLOCKS);
    for (let i = blocks.length - 1; i >= start; i--) {
      const block = blocks[i]!;
      if (block.kind === "user") {
        if (latestRole === null) latestRole = "user";
        const text = userTextOf(block);
        if (text) {
          if (latestUserMessage === null) latestUserMessage = limitText(text, MAX_STYLE_SAMPLE_CHARS);
          if (recentUserMessages.length < MAX_STYLE_SAMPLES) recentUserMessages.push(text);
        }
      } else if (block.kind === "assistant" && block.origin?.kind !== "agent") {
        if (latestRole === null) latestRole = "assistant";
        if (!latestAssistantSeen) {
          latestAssistantSeen = true;
          if (block.complete === false) streaming = true;
        }
        if (latestReply === null && block.complete !== false) {
          const text = (block.text ?? "").trim();
          if (text) latestReply = limitText(text, MAX_REPLY_CHARS);
        }
      }
    }
  }
  recentUserMessages.reverse();

  const explicitReply = typeof input.reply === "string" ? input.reply.trim() : "";
  const explicitUser = typeof input.userMessage === "string" ? input.userMessage.trim() : "";
  if (!hasBlocks) {
    if (explicitReply) {
      latestReply = limitText(explicitReply, MAX_REPLY_CHARS);
      latestRole = "assistant";
    }
    if (explicitUser) {
      latestUserMessage = limitText(explicitUser, MAX_STYLE_SAMPLE_CHARS);
      if (latestRole === null) latestRole = "user";
    }
  } else {
    if (!latestReply && explicitReply) latestReply = limitText(explicitReply, MAX_REPLY_CHARS);
    if (!latestUserMessage && explicitUser) latestUserMessage = limitText(explicitUser, MAX_STYLE_SAMPLE_CHARS);
  }

  if (latestUserMessage && !recentUserMessages.includes(latestUserMessage)) {
    recentUserMessages.push(latestUserMessage);
    if (recentUserMessages.length > MAX_STYLE_SAMPLES) recentUserMessages.shift();
  }

  const lastBlock = hasBlocks ? blocks[blocks.length - 1]! : null;
  const lastSeq =
    typeof input.lastSeq === "number" && Number.isFinite(input.lastSeq)
      ? input.lastSeq
      : (lastBlock?.seq ?? 0);
  const assistantQuestion = latestReply ? lastQuestionFromReply(latestReply) : null;
  return {
    latestReply,
    latestUserMessage,
    assistantQuestion,
    recentUserMessages,
    latestRole,
    streaming,
    title: input.title?.trim() || null,
    lastSeq,
    tailKey: anchorTailKey(lastBlock, latestReply, latestUserMessage),
  };
}

export function suggestionAnchorFor(input: ReplySuggestionInput): ReplySuggestionAnchor {
  const context = extractReplyContext(input);
  return {
    threadId: input.threadId ?? "",
    lastSeq: context.lastSeq,
    tailKey: context.tailKey,
  };
}

function isSuppressedStatus(status?: string | null): boolean {
  return !!status && SUPPRESSED_STATUSES[status] === true;
}

/** True when a cached suggestion set no longer describes the latest state. */
export function isSuggestionStale(
  set: ReplySuggestionSet | null | undefined,
  current: ReplySuggestionCurrent | null | undefined,
): boolean {
  if (!set || !set.suggestions.length) return true;
  if (!current) return true;
  if (isSuppressedStatus(current.status)) return true;
  if (
    current.threadId !== undefined &&
    current.threadId !== null &&
    (current.threadId ?? "") !== set.anchor.threadId
  ) {
    return true;
  }
  if (
    typeof current.lastSeq === "number" &&
    Number.isFinite(current.lastSeq) &&
    current.lastSeq !== set.anchor.lastSeq
  ) {
    return true;
  }
  if (current.blocks || current.reply !== undefined || current.userMessage !== undefined) {
    const anchor = suggestionAnchorFor({
      ...current,
      threadId: current.threadId ?? set.anchor.threadId,
    });
    if (anchor.tailKey !== set.anchor.tailKey) return true;
  }
  return false;
}

export function liveReplySuggestions(
  set: ReplySuggestionSet | null | undefined,
  current: ReplySuggestionCurrent | null | undefined,
): ReplySuggestion[] {
  return isSuggestionStale(set, current) ? [] : set!.suggestions;
}

export function latestUserMessageKey(
  blocks: readonly ReplySuggestionBlock[] | null | undefined,
  threadId?: string | null,
): string | null {
  if (!blocks || !blocks.length) return null;
  const start = Math.max(0, blocks.length - MAX_SCAN_BLOCKS);
  for (let i = blocks.length - 1; i >= start; i--) {
    const block = blocks[i]!;
    if (block.kind === "user" && userTextOf(block)) return `${threadId ?? ""}:${block.id}`;
  }
  return null;
}

function stripQuestionFrame(raw: string): string {
  let text = raw.trim();
  for (let pass = 0; pass < 2; pass++) {
    const before = text;
    text = text
      .replace(/^(?:which|what|mau yang mana|pilih)\b[^,]*,\s*/i, "")
      .replace(/^(?:so|and|ok(?:ay)?|well|then)[,\s]+/i, "")
      .replace(
        /^(?:should i|shall i|should we|shall we|do you want me to|do you want us to|do you want|would you like me to|would you like|would you prefer|do you prefer|can i|could i|may i|is it better to|is it okay to|is it ok to|which do you prefer|which would you prefer|which one do you prefer|which one|which|what do you prefer|what would you prefer|mau saya|ingin saya|perlu saya|sebaiknya|lebih baik|apakah (?:saya|kita)|boleh saya|bisakah saya|mau yang mana|pilih yang mana|pilih|mau)\s+/i,
        "",
      )
      .trim();
    if (text === before) break;
  }
  return text;
}

function cleanOptionText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "");
  text = text.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, "");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*]+)\*/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = collapse(text);
  text = text.replace(/^[,;:\-–—]\s*/, "").replace(/[.?!:;,\s]+$/, "");
  return text.trim();
}

function isValidOption(text: string): boolean {
  if (!text) return false;
  if (text.length > 48) return false;
  if (text.split(/\s+/).length > 8) return false;
  if (/^(?:or|atau)$/i.test(text)) return false;
  if (/https?:\/\//i.test(text)) return false;
  if (UNSAFE_SUGGESTION.test(text)) return false;
  return true;
}

function dedupeOptions(options: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const option of options) {
    const key = normalizeSuggestionKey(option);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(option);
  }
  return out;
}

function extractChoiceOptions(question: string, replyWithoutFences: string): string[] {
  if (/\b(?:which|choose|pick|prefer|option|options|one of|mau yang mana|pilih|opsi)\b/i.test(question)) {
    const lines = replyWithoutFences.split(/\r?\n/);
    const listed: string[] = [];
    for (let i = Math.max(0, lines.length - 30); i < lines.length; i++) {
      const match = /^\s*(?:[-*•]|\d{1,2}[.)])\s+(.+)$/.exec(lines[i]!);
      if (!match) continue;
      const option = cleanOptionText(match[1]!);
      if (isValidOption(option)) listed.push(option);
      if (listed.length >= 3) break;
    }
    const deduped = dedupeOptions(listed).slice(0, 3);
    if (deduped.length >= 2) return deduped;
  }

  const q = question.replace(/\?+\s*$/, "").trim().replace(/\s+dulu$/i, "");
  const parts = q.split(/\s+(?:or|atau)\s+/i);
  if (parts.length < 2) return [];
  const left = stripQuestionFrame(parts[0]!);
  if (!left) return [];
  const leftItems = left.includes(",") ? left.split(",") : [left];
  const raw = [...leftItems, ...parts.slice(1)].map((part) => stripQuestionFrame(part)).map(cleanOptionText);
  if (raw.length === 2) raw[1] = trimSharedTail(raw[0]!, raw[1]!);
  const options = dedupeOptions(raw.filter(isValidOption)).slice(0, 3);
  return options.length >= 2 ? options : [];
}

/** "use tabs or spaces for the formatter" -> the shared trailing phrase belongs to the question. */
function trimSharedTail(left: string, right: string): string {
  if (OPTION_VERB.test(right)) return right;
  const tail = /\s+(?:for|in|on|with|to|from|untuk|buat|di|ke|pada)\s+.*$/i.exec(right);
  if (!tail?.[0]) return right;
  if (/\s+(?:for|in|on|with|to|from|untuk|buat|di|ke|pada)\s+/i.test(left)) return right;
  return right.slice(0, tail.index).trim();
}

function optionToSuggestion(option: string, language: ReplySuggestionLanguage): string {
  const cleaned = option.trim();
  if (OPTION_VERB.test(cleaned)) return cleaned;
  return language === "id" ? `Pakai ${cleaned}` : `Use ${cleaned}`;
}

function learnPhrase(
  profile: ReplyStyleProfile | null | undefined,
  language: ReplySuggestionLanguage,
  category: PhraseCategory,
): string | null {
  if (!profile || profile.samples <= 0) return null;
  let best: string | null = null;
  let bestCount = 0;
  for (const [phrase, count] of Object.entries(profile.phrases)) {
    const entry = PHRASES[phrase];
    if (!entry || entry.language !== language || entry.category !== category) continue;
    if (count > bestCount || (count === bestCount && best !== null && phrase < best)) {
      best = phrase;
      bestCount = count;
    }
  }
  return best;
}

interface EffectiveStyle {
  language: ReplySuggestionLanguage;
  casing: ReplySuggestionCasing;
  terminalDot: boolean;
  preferShort: boolean;
  profile: ReplyStyleProfile | null;
}

function pickDominantCasing(
  samples: readonly string[],
  profile: ReplyStyleProfile | null,
): ReplySuggestionCasing {
  const counts: Record<ReplySuggestionCasing, number> = { lower: 0, sentence: 0, upper: 0 };
  for (const sample of samples) counts[classifyCasing(sample)]++;
  let max = Math.max(counts.lower, counts.sentence, counts.upper);
  if (max === 0 && profile && profile.samples > 0) {
    counts.lower = profile.casing.lower;
    counts.sentence = profile.casing.sentence;
    counts.upper = profile.casing.upper;
    max = Math.max(counts.lower, counts.sentence, counts.upper);
  }
  if (max === 0) return "sentence";
  if (counts.lower === max) return "lower";
  if (counts.upper === max) return "upper";
  return "sentence";
}

function resolveStyle(
  context: ReplyContext,
  options: ReplySuggestionOptions,
  language: ReplySuggestionLanguage,
): EffectiveStyle {
  const profile = options.personalization !== false && options.profile ? options.profile : null;
  const samples = context.recentUserMessages;
  let casing: ReplySuggestionCasing;
  let terminalDot = false;
  let preferShort = false;

  if (samples.length > 0) {
    casing = pickDominantCasing(samples, profile);
    let dots = 0;
    let short = 0;
    let words = 0;
    for (const sample of samples) {
      if (endsTerminalPunctuation(sample)) dots++;
      const count = sample.trim().split(/\s+/).filter(Boolean).length;
      words += count;
      if (count <= 4) short++;
    }
    terminalDot = dots > samples.length - dots;
    preferShort = short / samples.length >= 0.6 || words / samples.length <= 3.5;
  } else if (profile && profile.samples > 0) {
    casing = pickDominantCasing([], profile);
    terminalDot = profile.terminalDot > profile.terminalBare;
    const avgWords = profile.words / profile.samples;
    preferShort = avgWords <= 3.5 || profile.short / profile.samples >= 0.6;
  } else if (context.assistantQuestion) {
    casing = classifyCasing(context.assistantQuestion);
  } else {
    casing = "sentence";
  }

  return { language, casing, terminalDot, preferShort, profile };
}

function resolveLanguage(
  context: ReplyContext,
  options: ReplySuggestionOptions,
): ReplySuggestionLanguage {
  const fromUser = context.latestUserMessage ? detectReplyLanguage(context.latestUserMessage) : "unknown";
  if (fromUser !== "unknown") return fromUser;
  const fromQuestion = context.assistantQuestion ? detectReplyLanguage(context.assistantQuestion) : "unknown";
  if (fromQuestion !== "unknown") return fromQuestion;
  const fromReply = context.latestReply ? detectReplyLanguage(stripCodeFences(context.latestReply)) : "unknown";
  if (fromReply !== "unknown") return fromReply;
  if (options.personalization !== false && options.profile) {
    const fromProfile = dominantProfileLanguage(options.profile);
    if (fromProfile !== "unknown") return fromProfile;
  }
  return "en";
}

interface RawCandidate {
  text: string;
  kind: ReplySuggestionKind;
}

function yesNoCandidates(language: ReplySuggestionLanguage, style: EffectiveStyle): RawCandidate[] {
  const templates = TEMPLATES[language];
  const learnedAffirmative = learnPhrase(style.profile, language, "affirmative");
  const learnedNegative = learnPhrase(style.profile, language, "negative");
  const learnedDefer = learnPhrase(style.profile, language, "defer");
  const affirmative =
    learnedAffirmative ?? (style.preferShort ? templates.affirmativeShort : templates.affirmative);
  const negative = learnedNegative ?? (style.preferShort ? templates.negativeShort : templates.negative);
  const defer = learnedDefer ?? (style.preferShort ? templates.deferShort : templates.defer);
  return [
    { text: affirmative, kind: "answer" },
    { text: negative, kind: "answer" },
    { text: defer, kind: "answer" },
  ];
}

function asksYesNo(question: string): boolean {
  const trimmed = question.trim();
  if (YES_NO_START.test(trimmed)) return true;
  if (YES_NO_ID_START.test(trimmed)) return true;
  return /\b(?:want me to|need me to|would you like me to|let me know if|let me know whether|confirm if|confirm whether|if you want|if you'd like|if you would like|if you prefer|mau saya|ingin saya|perlu saya|kalau mau|jika mau)\b/i.test(
    trimmed,
  );
}

function asksWh(question: string): boolean {
  return WH_START.test(question.trim());
}

function followUpCandidates(
  language: ReplySuggestionLanguage,
  candidates: RawCandidate[],
  context: ReplyContext,
  replyWithoutFences: string,
  replyProse: string,
): RawCandidate[] {
  const combined = `${context.title ?? ""}\n${context.latestUserMessage ?? ""}\n${replyWithoutFences}`;
  const codeContext = CODE_CONTEXT.test(combined);
  const mentionsTests = TESTS_MENTIONED.test(combined);
  const testsFailed = mentionsTests && TESTS_FAILED.test(replyProse);
  const testsPassed = !testsFailed && mentionsTests && TESTS_PASSED.test(replyProse);
  const mentionsPr = PR_MENTIONED.test(combined);
  const changed = codeContext && CHANGE_WORDS.test(replyProse);

  const push = (group: keyof typeof FOLLOW_UPS) => {
    for (const text of FOLLOW_UPS[group][language]) candidates.push({ text, kind: "follow_up" });
  };
  if (testsFailed) push("testsFailed");
  if (mentionsPr) push("pr");
  if (testsPassed) push("testsPassed");
  if (changed) push("changed");
  if (replyProse.length > 500) push("explained");

  const fallback = codeContext ? FALLBACK_CODE[language] : FALLBACK_CHAT[language];
  for (const text of fallback) candidates.push({ text, kind: "follow_up" });
  return candidates;
}

function buildCandidates(
  context: ReplyContext,
  style: EffectiveStyle,
  replyWithoutFences: string,
  replyProse: string,
): RawCandidate[] {
  const language = style.language;
  if (context.assistantQuestion) {
    const question = context.assistantQuestion;
    const options = extractChoiceOptions(question, replyWithoutFences);
    if (options.length >= 2) {
      const candidates: RawCandidate[] = options.map((option) => ({
        text: optionToSuggestion(option, language),
        kind: "answer",
      }));
      const either = style.preferShort ? TEMPLATES[language].eitherShort : TEMPLATES[language].either;
      candidates.push({ text: either, kind: "answer" });
      return candidates;
    }
    if (asksYesNo(question)) return yesNoCandidates(language, style);
    if (asksWh(question)) {
      return FOLLOW_UPS.wh[language].map((text) => ({ text, kind: "answer" }));
    }
    return yesNoCandidates(language, style);
  }
  return followUpCandidates(language, [], context, replyWithoutFences, replyProse);
}

function normalizeSuggestionKey(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f\u0400-\u04ff\u0600-\u06ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, " ")
    .trim();
  return cleaned || text.toLowerCase().trim();
}

function applyStyleToText(text: string, style: EffectiveStyle): string {
  let result = collapse(text);
  if (style.casing === "lower") result = result.toLowerCase();
  else if (style.casing === "upper") result = result.toUpperCase();
  else result = result.replace(/^([^A-Za-z]*)([a-z])/, (_match, prefix: string, letter: string) => prefix + letter.toUpperCase());
  if (style.terminalDot) {
    if (!/[.!?]$/.test(result)) result += ".";
  } else {
    result = result.replace(/[.!]+$/, "");
  }
  return result;
}

export function isValidSuggestionText(text: string): boolean {
  if (!text || text.length > MAX_SUGGESTION_CHARS) return false;
  if (/\n/.test(text)) return false;
  if (/https?:\/\//i.test(text)) return false;
  if (UNSAFE_SUGGESTION.test(text)) return false;
  return true;
}

function clampMax(max: number | undefined): number {
  if (typeof max !== "number" || !Number.isFinite(max)) return 3;
  return Math.min(MAX_REPLY_SUGGESTIONS, Math.max(MIN_REPLY_SUGGESTIONS, Math.floor(max)));
}

/**
 * Derive 2-4 short, distinct suggestions for a settled thread snapshot, or
 * null when there is nothing safe/fresh to suggest.
 */
export function deriveReplySuggestions(
  input: ReplySuggestionInput | null | undefined,
  options: ReplySuggestionOptions = {},
): ReplySuggestionSet | null {
  if (!input) return null;
  if (isSuppressedStatus(input.status)) return null;
  const context = extractReplyContext(input);
  if (!context.latestReply) return null;
  if (context.latestRole !== "assistant") return null;
  if (context.streaming) return null;
  if (!context.latestReply.trim()) return null;

  const replyWithoutFences = stripCodeFences(context.latestReply);
  const replyProse = replyWithoutFences.replace(/`[^`\n]+`/g, " ");
  const promptText = context.assistantQuestion ?? lastSentence(replyProse);
  if (isSensitivePrompt(promptText)) return null;

  const language = resolveLanguage(context, options);
  const style = resolveStyle(context, options, language);
  const raw = buildCandidates(context, style, replyWithoutFences, replyProse);

  const max = clampMax(options.max);
  const suggestions: ReplySuggestion[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    if (suggestions.length >= max) break;
    const text = applyStyleToText(candidate.text, style);
    if (!isValidSuggestionText(text)) continue;
    const key = normalizeSuggestionKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    suggestions.push({
      id: `rs_${hashText(`${candidate.kind}|${key}`)}`,
      text,
      kind: candidate.kind,
    });
  }

  if (suggestions.length < MIN_REPLY_SUGGESTIONS) {
    const fallback = CODE_CONTEXT.test(`${context.title ?? ""}\n${context.latestUserMessage ?? ""}\n${replyWithoutFences}`)
      ? FALLBACK_CODE[language]
      : FALLBACK_CHAT[language];
    for (const rawText of fallback) {
      if (suggestions.length >= MIN_REPLY_SUGGESTIONS) break;
      const text = applyStyleToText(rawText, style);
      if (!isValidSuggestionText(text)) continue;
      const key = normalizeSuggestionKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      suggestions.push({
        id: `rs_${hashText(`follow_up|${key}`)}`,
        text,
        kind: "follow_up",
      });
    }
  }

  if (!suggestions.length) return null;
  return {
    anchor: {
      threadId: input.threadId ?? "",
      lastSeq: context.lastSeq,
      tailKey: context.tailKey,
    },
    suggestions,
  };
}

/** Convenience for callers that only need the suggestion texts. */
export function replySuggestionsFor(
  input: ReplySuggestionInput | null | undefined,
  options: ReplySuggestionOptions = {},
): ReplySuggestion[] {
  return deriveReplySuggestions(input, options)?.suggestions ?? [];
}

export const replyProviders = ["codex", "claude-code", "omp", "pi", "antigravity"] as const;
export type ReplyProvider = typeof replyProviders[number];
export type ConnectedReplyModel = { provider: ReplyProvider; id: string; instance: string; machine: string };
export type ReplyModelPreference = "on-device" | { provider: string; id: string; instance?: string; machine?: string };

export function isConnectedReplyModel(value: ReplyModelPreference): value is ConnectedReplyModel {
  return value !== "on-device" && replyProviders.some(kind => kind === value.provider)
    && !!value.instance && !!value.machine;
}

/** Never redirect a saved login to the same-named account on another computer. */
export function connectedReplyTarget(value: ReplyModelPreference, machine?: string) {
  return isConnectedReplyModel(value) && value.machine === machine ? value : undefined;
}

export function parseReplyModel(value: unknown): ReplyModelPreference {
  if (!value || typeof value !== "object") return "on-device";
  const { provider, id, instance, machine } = value as Record<string, unknown>;
  if (typeof provider !== "string" || !provider.trim() || typeof id !== "string" || !id.trim()) return "on-device";
  if (typeof instance === "string" && instance.trim() && typeof machine === "string" && machine.trim()) {
    return { provider, id, instance, machine };
  }
  return { provider, id };
}
