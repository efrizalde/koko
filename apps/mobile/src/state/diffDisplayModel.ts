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

export interface WhitespaceFilter {
  /** The patch with whitespace-only hunks removed; file headers stay. */
  text: string;
  hiddenHunks: number;
  /** Every hunk was whitespace-only, so only headers (if any) remain. */
  whitespaceOnly: boolean;
}

/**
 * The patch with whitespace-only hunks removed, file by file. A patch with
 * no hunk headers (a tool edit's bare -/+ lines) is one implicit hunk.
 * Binary files and header-only patches pass through untouched. Nothing
 * here re-runs git; the caller's original text stays the copy source.
 */
export function hideWhitespaceOnlyPatch(patch: string): WhitespaceFilter {
  const chunks = patch.split(/(?=^diff --git )/m).filter(Boolean);
  if (!chunks.length) return { text: patch, hiddenHunks: 0, whitespaceOnly: false };
  let hiddenHunks = 0;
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
      if (!hunkIsWhitespaceOnly(body)) return chunk;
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
      else out.push(...hunk);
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
    whitespaceOnly: totalHunks > 0 && hiddenHunks === totalHunks,
  };
}
