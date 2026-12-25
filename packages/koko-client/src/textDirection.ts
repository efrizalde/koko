// The direction a name or title is written in, from the text itself.
//
// Truncated rows (attachment chips, thread titles, plan headings, pull
// request titles, picker rows) are laid out left to right by the surrounding
// row. A long Arabic or Hebrew name in such a row loses its opening words:
// the cut lands at the start of the name instead of its end. Laying the text
// out in its own direction keeps the opening visible and puts the ellipsis
// at the logical end, without flipping the row around it.
//
// The direction is the first strong character's, the same rule `dir="auto"`
// uses: leading digits, punctuation, emoji, and spaces are weak or neutral
// and do not decide it, so "2026 <arabic>.pdf" is right to left while
// "report <arabic>.pdf" stays left to right exactly as today.

export type TextDirection = "ltr" | "rtl";

// Strong right-to-left letter ranges: Hebrew, Arabic and its supplements and
// presentation forms, Syriac, Thaana, NKo, Samaritan, Mandaic, and Adlam.
// Digit subranges inside these blocks are weak and are skipped before this
// table is consulted.
const RTL_RANGES: readonly (readonly [number, number])[] = [
  [0x05d0, 0x05ea], // Hebrew letters
  [0x05f0, 0x05f2],
  [0x0620, 0x064a], // Arabic letters
  [0x066e, 0x06d3],
  [0x06d5, 0x06dc],
  [0x06e5, 0x06e6],
  [0x06ee, 0x06fc],
  [0x06ff, 0x06ff],
  [0x0700, 0x074a], // Syriac
  [0x0750, 0x077f], // Arabic supplement
  [0x0780, 0x07b1], // Thaana
  [0x07ca, 0x07ea], // NKo letters (07c0-07c9 are digits)
  [0x0800, 0x083e], // Samaritan
  [0x0840, 0x085b], // Mandaic
  [0x0860, 0x086a], // Syriac supplement
  [0x0870, 0x088e], // Arabic extended-B
  [0x08a0, 0x08ff], // Arabic extended-A
  [0xfb1d, 0xfb4f], // Hebrew presentation forms
  [0xfb50, 0xfdff], // Arabic presentation forms-A
  [0xfe70, 0xfeff], // Arabic presentation forms-B
  [0x1e900, 0x1e95f], // Adlam
  [0x1ee00, 0x1eeff], // Arabic mathematical alphabetic symbols
];

// Weak digits inside or near the blocks above: Arabic-Indic, extended
// Arabic-Indic, NKo, and fullwidth digits never decide direction.
function isWeakDigit(code: number): boolean {
  return (
    (code >= 0x0030 && code <= 0x0039) ||
    (code >= 0x0660 && code <= 0x0669) ||
    (code >= 0x06f0 && code <= 0x06f9) ||
    (code >= 0x07c0 && code <= 0x07c9) ||
    (code >= 0x08e0 && code <= 0x08e1) ||
    (code >= 0xff10 && code <= 0xff19)
  );
}

// Strong left-to-right letters, by script block. Anything not listed here or
// above (punctuation, symbols, emoji, combining marks, unassigned planes) is
// treated as neutral and skipped.
function isLeftToRightLetter(code: number): boolean {
  return (
    (code >= 0x0041 && code <= 0x005a) || // A-Z
    (code >= 0x0061 && code <= 0x007a) || // a-z
    (code >= 0x00c0 && code <= 0x024f) || // Latin-1 letters and Latin Extended
    (code >= 0x0250 && code <= 0x02af) || // IPA extensions
    (code >= 0x0370 && code <= 0x052f) || // Greek, Cyrillic
    (code >= 0x0531 && code <= 0x058f) || // Armenian
    (code >= 0x0900 && code <= 0x167f) || // Indic, Thai, Lao, Tibetan, Myanmar, Georgian, Hangul Jamo, Ethiopic, Cherokee, Canadian Aboriginal
    (code >= 0x1681 && code <= 0x180d) || // Ogham, Runic, Tagalog, Hanunoo, Buhid, Tagbanwa, Khmer, Mongolian
    (code >= 0x1810 && code <= 0x1fff) || // Limbu through Greek Extended (1e900+ Adlam is checked first)
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana, Katakana
    (code >= 0x3100 && code <= 0x31ff) || // Bopomofo, Hangul compatibility, Kanbun, CJK strokes
    (code >= 0x3400 && code <= 0x9fff) || // CJK
    (code >= 0xa000 && code <= 0xafff) || // Yi, Lisu, Vai, Cyrillic Extended-B, Bamum, Latin Extended-D
    (code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
    (code >= 0xff21 && code <= 0xff3a) || // Fullwidth A-Z
    (code >= 0xff41 && code <= 0xff5a) || // Fullwidth a-z
    (code >= 0x10400 && code <= 0x104ff) || // Deseret, Shavian
    (code >= 0x11000 && code <= 0x11fff) || // Brahmi and other Indic blocks
    (code >= 0x16a00 && code <= 0x16fff) || // Miao, Tangut components
    (code >= 0x20000 && code <= 0x2fa1f) // CJK extension planes
  );
}

/**
 * The direction of the first strong character in `text`, or null when the
 * text has none (digits, punctuation, and emoji only). Explicit left-to-right
 * and right-to-left marks count as strong, as they do for `dir="auto"`.
 */
function strongLetterDirection(code: number): TextDirection | null {
  if (isWeakDigit(code)) return null;
  // Old South Arabian and Old North Arabian are right to left.
  if ((code >= 0x10a60 && code <= 0x10a9f) || (code >= 0x10ac0 && code <= 0x10aff)) return "rtl";
  for (const [low, high] of RTL_RANGES) {
    if (code >= low && code <= high) return "rtl";
  }
  return isLeftToRightLetter(code) ? "ltr" : null;
}

export function firstStrongDirection(text: string): TextDirection | null {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x200e) return "ltr"; // left-to-right mark
    if (code === 0x200f || code === 0x061c) return "rtl"; // right-to-left / Arabic letter mark
    const direction = strongLetterDirection(code);
    if (direction) return direction;
  }
  return null;
}

/**
 * `text` with fenced code blocks removed. A fence opens with three or more
 * backticks or tildes, optionally followed by an info string on the same
 * line, and closes with at least as many of the same marker alone on a line.
 * An unclosed fence runs to the end, as it does while a draft is being typed.
 */
function stripFencedCode(text: string): string {
  const kept: string[] = [];
  let fence: { marker: string; length: number } | null = null;
  for (const line of text.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (match && match[1]![0] === fence.marker && match[1]!.length >= fence.length && !match[2]!.trim()) {
        fence = null;
      }
      continue;
    }
    if (match && !(match[1]![0] === "`" && match[2]!.includes("`"))) {
      fence = { marker: match[1]![0]!, length: match[1]!.length };
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/**
 * The direction most of the prose in `text` is written in, for a block of
 * prose rather than a name: a paragraph that is mostly Arabic or Hebrew
 * reads right to left even when it opens with an English term, and one
 * English sentence inside it does not flip the rest. Code, display math,
 * and URLs do not count, since they stay left to right either way. Null
 * when no letters decide it (none, or an even split), so the block keeps
 * the surrounding direction instead of guessing.
 */
export function majorityDirection(text: string): TextDirection | null {
  const prose = stripFencedCode(text)
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, " ");
  let rtl = 0;
  let ltr = 0;
  for (const char of prose) {
    const direction = strongLetterDirection(char.codePointAt(0) ?? 0);
    if (direction === "rtl") rtl += 1;
    else if (direction === "ltr") ltr += 1;
  }
  if (rtl === ltr) return null;
  return rtl > ltr ? "rtl" : "ltr";
}

/** True when `text` is written right to left by its first strong character. */
export function isRightToLeftText(text: string): boolean {
  return firstStrongDirection(text) === "rtl";
}

/**
 * The first strong direction of rendered children: strings and numbers in
 * order, descending into arrays and elements' `children`. A title built as
 * `{name} · {count}` is judged by the name, a chip that leads with a Latin
 * prefix stays left to right, and icon-only children yield null.
 */
export function firstStrongDirectionOf(children: unknown): TextDirection | null {
  if (typeof children === "string") return firstStrongDirection(children);
  if (typeof children === "number") return null;
  if (Array.isArray(children)) {
    for (const child of children) {
      const direction = firstStrongDirectionOf(child);
      if (direction) return direction;
    }
    return null;
  }
  if (children && typeof children === "object") {
    const props = (children as { props?: { children?: unknown } }).props;
    if (props && "children" in props) return firstStrongDirectionOf(props.children);
  }
  return null;
}
