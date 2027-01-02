// Mobile diff display choices (#43): the palette additions and deletions
// are drawn in, and whether whitespace-only hunks fold away. Pure text and
// value work; `diffDisplay.ts` keeps the choice on this device. The desktop
// pane offers the same two choices with the same colorblind hues, so a
// reader who set them there recognises them here.

export type DiffPalette = "default" | "colorblind";

export interface DiffDisplaySettings {
  palette: DiffPalette;
  hideWhitespace: boolean;
}

export const DEFAULT_DIFF_DISPLAY: DiffDisplaySettings = {
  palette: "default",
  hideWhitespace: false,
};

/** Blue and vermillion, distinguishable without red/green vision. */
export const COLORBLIND_DIFF_COLORS = { add: "#0072B2", del: "#D55E00" } as const;

/** The add/remove colours for a palette; the default palette keeps the theme's. */
export function diffPaletteColors(
  palette: DiffPalette,
  theme: { add: string; del: string },
): { add: string; del: string } {
  return palette === "colorblind" ? { ...COLORBLIND_DIFF_COLORS } : theme;
}

/** A stored value read back defensively: anything unrecognised is the default. */
export function normalizeDiffDisplay(value: unknown): DiffDisplaySettings {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_DIFF_DISPLAY };
    }
  }
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<DiffDisplaySettings>;
  return {
    palette: record.palette === "colorblind" ? "colorblind" : "default",
    hideWhitespace: record.hideWhitespace === true,
  };
}

export function serializeDiffDisplay(settings: DiffDisplaySettings): string {
  return JSON.stringify(normalizeDiffDisplay(settings));
}

const squeeze = (text: string) => text.replace(/\s+/g, "");

/** A hunk whose removed and added lines carry the same text once whitespace is squeezed out. */
function hunkIsWhitespaceOnly(lines: readonly string[]): boolean {
  const removed = lines.filter((l) => l.startsWith("-")).map((l) => squeeze(l.slice(1))).join("");
  const added = lines.filter((l) => l.startsWith("+")).map((l) => squeeze(l.slice(1))).join("");
  const changed = lines.some((l) => l.startsWith("-") || l.startsWith("+"));
  return changed && removed === added;
}

/**
 * Lines with whitespace-only pairs read as context: a removed line paired
 * with the added line in the same position of its run, when the two carry
 * the same text once whitespace is squeezed out. The pair becomes one
 * context line in the added spelling, so hunk counts and line numbers
 * stay exact. Mirrors the desktop pane's filter.
 */
function ignoreWhitespaceLines(body: readonly string[]): { lines: string[]; hidden: number } {
  const lines: string[] = [];
  let hidden = 0;
  let i = 0;
  while (i < body.length) {
    if (!body[i]!.startsWith("-")) {
      lines.push(body[i++]!);
      continue;
    }
    // A no-newline marker rides with the change line before it, so a
    // whitespace-only last line still pairs with its added spelling
    // instead of the marker splitting the run in two.
    const dels: string[] = [];
    const delMarkers = new Map<number, string>();
    while (i < body.length && body[i]!.startsWith("-")) {
      dels.push(body[i++]!);
      if (body[i]?.startsWith("\\")) delMarkers.set(dels.length - 1, body[i++]!);
    }
    const adds: string[] = [];
    const addMarkers = new Map<number, string>();
    while (i < body.length && body[i]!.startsWith("+")) {
      adds.push(body[i++]!);
      if (body[i]?.startsWith("\\")) addMarkers.set(adds.length - 1, body[i++]!);
    }
    const paired = new Set<number>();
    dels.forEach((del, n) => {
      const add = adds[n];
      if (add !== undefined && squeeze(del.slice(1)) === squeeze(add.slice(1))) paired.add(n);
    });
    dels.forEach((del, n) => {
      lines.push(paired.has(n) ? ` ${adds[n]!.slice(1)}` : del);
      const marker = delMarkers.get(n) ?? (paired.has(n) ? addMarkers.get(n) : undefined);
      if (marker) lines.push(marker);
    });
    adds.forEach((add, n) => {
      if (!paired.has(n)) {
        lines.push(add);
        const marker = addMarkers.get(n);
        if (marker) lines.push(marker);
      }
    });
    hidden += paired.size;
  }
  return { lines, hidden };
}

export interface WhitespaceFilter {
  /** The patch with whitespace-only changes ignored; file headers stay. */
  text: string;
  hiddenHunks: number;
  /** Whitespace-only line pairs inside mixed hunks, read as context. */
  hiddenLines: number;
  /** Every hunk was whitespace-only, so only headers (if any) remain. */
  whitespaceOnly: boolean;
}

/**
 * The patch with whitespace-only changes ignored, file by file: whole
 * whitespace-only hunks fold away, and inside a mixed hunk the
 * whitespace-only line pairs read as context. A patch with no hunk
 * headers (a tool edit's bare -/+ lines) is one implicit hunk. Binary
 * files and header-only patches pass through untouched. Nothing here
 * re-runs git; the caller's original text stays the copy source.
 */
export function hideWhitespaceOnlyPatch(patch: string): WhitespaceFilter {
  const chunks = patch.split(/(?=^diff --git )/m).filter(Boolean);
  if (!chunks.length) return { text: patch, hiddenHunks: 0, hiddenLines: 0, whitespaceOnly: false };
  let hiddenHunks = 0;
  let hiddenLines = 0;
  let totalHunks = 0;
  const kept = chunks.map((chunk) => {
    const lines = chunk.split("\n");
    if (!lines.some((l) => l.startsWith("@@"))) {
      // Header lines (--- / +++ as a pair, index, modes) are not changes.
      const body = lines.filter(
        (l, i) =>
          !((l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) ||
            (l.startsWith("+++ ") && lines[i - 1]?.startsWith("--- "))),
      );
      if (!body.some((l) => l.startsWith("-") || l.startsWith("+"))) return chunk;
      totalHunks++;
      if (!hunkIsWhitespaceOnly(body)) {
        const ignored = ignoreWhitespaceLines(lines);
        hiddenLines += ignored.hidden;
        return ignored.lines.join("\n");
      }
      hiddenHunks++;
      return lines
        .filter((l) => !(l.startsWith("-") || l.startsWith("+")) || l.startsWith("--- ") || l.startsWith("+++ "))
        .join("\n");
    }
    const out: string[] = [];
    let hunk: string[] | null = null;
    const flush = () => {
      if (!hunk) return;
      totalHunks++;
      if (hunkIsWhitespaceOnly(hunk.slice(1))) hiddenHunks++;
      else {
        const ignored = ignoreWhitespaceLines(hunk.slice(1));
        hiddenLines += ignored.hidden;
        out.push(hunk[0]!, ...ignored.lines);
      }
      hunk = null;
    };
    for (const line of lines) {
      if (line.startsWith("@@")) {
        flush();
        hunk = [line];
      } else if (hunk) hunk.push(line);
      else out.push(line);
    }
    flush();
    return out.join("\n");
  });
  return {
    text: kept.join(""),
    hiddenHunks,
    hiddenLines,
    whitespaceOnly: totalHunks > 0 && hiddenHunks === totalHunks,
  };
}

/** One line naming what the whitespace filter hid, or null when it hid nothing. */
export function whitespaceHiddenLabel(hiddenHunks: number, hiddenLines: number): string | null {
  const parts = [
    hiddenHunks > 0 ? `${hiddenHunks} whitespace-only ${hiddenHunks === 1 ? "hunk" : "hunks"}` : "",
    hiddenLines > 0 ? `${hiddenLines} whitespace-only ${hiddenLines === 1 ? "line" : "lines"}` : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join(" and ")} hidden.` : null;
}
