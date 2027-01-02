// Copying a rendered Markdown table out of a transcript: find tables in
// Markdown source (the native table node does not expose its cells, so the
// source segment is the truth), and serialize one as Markdown, CSV, HTML or
// spreadsheet-ready tab-separated text. Both clients share this; each owns
// only its clipboard write and menu.

export type TableAlignment = "left" | "center" | "right" | null;

export interface ParsedTable {
  /** The table's Markdown source, quote markers removed, delimiter repaired by the caller when needed. */
  source: string;
  /** Header cells as written (inline Markdown kept). */
  header: string[];
  alignments: TableAlignment[];
  /** Body rows as written, padded to the header's width. */
  rows: string[][];
}

export type TableSegment =
  | { kind: "text"; text: string }
  | { kind: "table"; /** Source as written (quote markers kept), for rendering. */ text: string; table: ParsedTable };

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const DELIMITER_CELL = /^:?-+:?$/;

/** The line with its blockquote markers (`> `, nested) removed. */
function stripQuoteMarkers(line: string): string {
  let rest = line;
  for (let m = /^ {0,3}>[ \t]?/.exec(rest); m; m = /^ {0,3}>[ \t]?/.exec(rest)) rest = rest.slice(m[0].length);
  return rest;
}

/**
 * Split a table row into cells on unescaped pipes, dropping the empty ends a
 * leading/trailing pipe makes. Pipes inside code spans still split in GFM
 * tables unless escaped, so only `\|` is protected here; the cell text keeps
 * its other escapes for the serializers to resolve.
 */
export function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    // A doubled backslash is an escaped backslash, so a pipe after it still
    // splits the row: only a lone escaped pipe stays in its cell.
    if (ch === "\\" && line[i + 1] === "\\") { cell += "\\\\"; i++; }
    else if (ch === "\\" && line[i + 1] === "|") { cell += "|"; i++; }
    else if (ch === "|") { cells.push(cell); cell = ""; }
    else cell += ch;
  }
  cells.push(cell);
  if (cells.length > 1 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 1 && cells.at(-1)!.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

/** A delimiter row's alignments, or null when the line is not a delimiter row for `width` columns. GFM requires the counts to match; callers repair malformed delimiters before splitting. */
function delimiterAlignments(line: string, width: number): TableAlignment[] | null {
  if (!line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length !== width) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!DELIMITER_CELL.test(cell)) return null;
    alignments.push(cell.startsWith(":") && cell.endsWith(":") && cell.length > 1 ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : null);
  }
  return alignments;
}

/**
 * A table starting at line `start` of `lines` (already quote-stripped), or
 * null. The header needs at least two cells and a pipe; the delimiter row
 * must be valid GFM (callers repair malformed delimiters before splitting).
 * Body rows continue while lines hold a pipe and are not blank.
 */
function tableAt(lines: string[], start: number): { table: ParsedTable; next: number } | null {
  const headerLine = lines[start]!;
  if (!headerLine.includes("|")) return null;
  const header = splitTableRow(headerLine);
  if (header.length < 2) return null;
  const delimiter = lines[start + 1];
  if (delimiter === undefined) return null;
  const alignments = delimiterAlignments(delimiter, header.length);
  if (!alignments) return null;
  const rows: string[][] = [];
  let next = start + 2;
  for (; next < lines.length; next++) {
    const line = lines[next]!;
    if (!line.trim() || !line.includes("|")) break;
    const cells = splitTableRow(line);
    rows.push(header.map((_, i) => cells[i] ?? ""));
  }
  return { table: { source: lines.slice(start, next).join("\n"), header, alignments, rows }, next };
}

/**
 * Markdown text cut at its tables, fence-aware. A table inside a blockquote
 * is found through its quote markers; its segment keeps the markers for
 * rendering while the parsed table reads the de-quoted source. Text segments
 * keep their lines exactly; joining every segment's `text` with "\n"
 * reproduces the input.
 */
export function splitTables(text: string): TableSegment[] {
  if (!text.includes("|")) return [{ kind: "text", text }];
  const lines = text.split("\n");
  const stripped = lines.map(stripQuoteMarkers);
  const out: TableSegment[] = [];
  let pending: string[] = [];
  let fence = "";
  const flush = () => {
    if (pending.length) out.push({ kind: "text", text: pending.join("\n") });
    pending = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = FENCE.exec(stripped[i]!);
    if (fence) {
      // A closing fence carries no info string: a ```md line inside a fence
      // is code, not the end of it, so a table after it stays code too.
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = "";
      pending.push(line);
      continue;
    }
    // A backtick fence's info string holds no backtick; such a line is prose.
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) { fence = marker[1]!; pending.push(line); continue; }
    // A table may start here: a pipe-bearing line followed by a delimiter-looking one.
    const found = stripped[i]!.includes("|") && stripped[i + 1]?.includes("-") ? tableAt(stripped, i) : null;
    if (!found) { pending.push(line); continue; }
    flush();
    out.push({ kind: "table", text: lines.slice(i, found.next).join("\n"), table: found.table });
    i = found.next - 1;
  }
  flush();
  return out.length ? out : [{ kind: "text", text }];
}

/** Whether the text holds a table the copy menu can offer. */
export const hasTable = (text: string) => splitTables(text).some((segment) => segment.kind === "table");

const unescapePunctuation = (text: string) => text.replace(/\\([!-/:-@\[-`{-~])/g, "$1");

/** A link destination at `pos` (angle-bracketed or bare with balanced parentheses), escapes resolved. */
function destinationAt(text: string, pos: number): { destination: string; end: number } | null {
  if (text[pos] === "<") {
    const close = text.indexOf(">", pos + 1);
    return close > pos ? { destination: unescapePunctuation(text.slice(pos + 1, close)), end: close + 1 } : null;
  }
  let depth = 0, i = pos;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") { i++; continue; }
    if (c === " " || c === "\t" || c === "\n") break;
    if (c === "(") depth++;
    else if (c === ")") { if (!depth) break; depth--; }
  }
  return i > pos && !depth ? { destination: unescapePunctuation(text.slice(pos, i)), end: i } : null;
}

interface InlinePiece { text: string; code?: boolean; href?: string; strong?: boolean; emphasis?: boolean; deleted?: boolean }

/**
 * A formula in a cell, as written, or null: `$...$`, `$$...$$`, the backtick
 * form, and `\(...\)` / `\[...\]` (#75). Exporting a table preserves the raw
 * TeX, delimiters included, so the piece is the source slice itself and no
 * emphasis or escape inside it is resolved. The currency guard matches the
 * renderer's: a closing dollar preceded by a space or followed by a digit
 * does not close, so prices stay prose.
 */
function mathAt(cell: string, i: number): string | null {
  const rest = cell.slice(i);
  const bracket = /^\\([[(])([\s\S]*?)\\([\])])/.exec(rest);
  if (bracket && ((bracket[1] === "(" && bracket[3] === ")") || (bracket[1] === "[" && bracket[3] === "]")) && bracket[2]!.trim())
    return bracket[0];
  if (cell[i] !== "$") return null;
  const before = cell[i - 1];
  if (before !== undefined && /[0-9A-Za-z$\\]/.test(before)) return null;
  const ticked = /^\$`([^`]+)`\$/.exec(rest);
  if (ticked && ticked[1]!.trim()) return ticked[0];
  const display = /^\$\$([^$]+)\$\$/.exec(rest);
  if (display && display[1]!.trim() && !/^\s|\s$/.test(display[1]!)) return display[0];
  const inline = /^\$([^$`]+)\$/.exec(rest);
  if (!inline || !inline[1]!.trim() || /^\s|\s$/.test(inline[1]!)) return null;
  const after = cell[i + inline[0].length];
  if (after !== undefined && /[0-9]/.test(after)) return null;
  return inline[0];
}

/** A checkbox input tag's state marker, or null for any other tag. Only the `checked` attribute's presence is read. */
function checkboxMarker(tag: string): string | null {
  const attrs = /^<input\b([^>]*)>$/i.exec(tag)?.[1];
  if (attrs === undefined) return null;
  const type = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  if ((type?.[1] ?? type?.[2] ?? type?.[3] ?? "").trim().toLowerCase() !== "checkbox") return null;
  // Quoted values go first so a `checked` inside one (a value, a label) is not read as the attribute.
  const bare = attrs.replace(/"[^"]*"|'[^']*'/g, '""');
  return /(?:^|\s)checked(?=\s|=|\/|$)/i.test(bare) ? "[x]" : "[ ]";
}

/**
 * A cell's inline Markdown as pieces: code spans keep their text, formulas
 * keep their raw TeX, links keep label and destination, images keep their
 * alt text, emphasis keeps its words, HTML tags drop to their inner text
 * (`<br>` becomes a space, a checkbox input becomes its `[x]` / `[ ]` state,
 * other form controls drop without leaking their values).
 */
function inlinePieces(cell: string): InlinePiece[] {
  const pieces: InlinePiece[] = [];
  const push = (text: string, extra: Partial<InlinePiece> = {}) => { if (text) pieces.push({ text, ...extra }); };
  let i = 0;
  while (i < cell.length) {
    const rest = cell.slice(i);
    const code = /^(`+)([\s\S]*?)\1/.exec(rest);
    if (code) {
      // A code span's text: newlines become spaces, one padding space each side drops when both are there.
      let text = code[2]!.replace(/\n/g, " ");
      if (text.length > 1 && text.startsWith(" ") && text.endsWith(" ") && text.trim()) text = text.slice(1, -1);
      push(text, { code: true });
      i += code[0].length;
      continue;
    }
    const math = mathAt(cell, i);
    if (math) {
      push(math);
      i += math.length;
      continue;
    }
    const image = /^!\[([^\]]*)\]\((?:<([^>\n]+)>|([^()\s](?:[^()\n]*?(?:\([^()\n]*\))?)*?))(?:\s+"[^"\n]*")?\s*\)/.exec(rest);
    if (image) { push(unescapePunctuation(image[1]!)); i += image[0].length; continue; }
    const link = /^\[((?:\\.|[^\[\]\\])+)\]\(/.exec(rest);
    if (link) {
      const dest = destinationAt(cell, i + link[0].length);
      if (dest) {
        // Skip an optional title up to the closing paren.
        let end = dest.end;
        while (end < cell.length && cell[end] !== ")") end++;
        if (cell[end] === ")") {
          for (const piece of inlinePieces(link[1]!)) push(piece.text, { ...piece, href: dest.destination });
          i = end + 1;
          continue;
        }
      }
    }
    const autolink = /^<([a-z][a-z0-9+.-]{1,31}:[^<>\s]+)>/i.exec(rest) ?? /^<([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>/.exec(rest);
    if (autolink) { push(autolink[1]!, { href: autolink[1]!.includes(":") ? autolink[1]! : `mailto:${autolink[1]}` }); i += autolink[0].length; continue; }
    const strong = /^(\*\*|__)([\s\S]+?)\1/.exec(rest);
    if (strong) { for (const piece of inlinePieces(strong[2]!)) push(piece.text, { ...piece, strong: true }); i += strong[0].length; continue; }
    const deleted = /^~~([\s\S]+?)~~/.exec(rest);
    if (deleted) { for (const piece of inlinePieces(deleted[1]!)) push(piece.text, { ...piece, deleted: true }); i += deleted[0].length; continue; }
    const emphasis = /^(\*|_)([^*_]+?)\1/.exec(rest);
    if (emphasis) { for (const piece of inlinePieces(emphasis[2]!)) push(piece.text, { ...piece, emphasis: true }); i += emphasis[0].length; continue; }
    const tag = /^<[^>\n]+>/.exec(rest);
    if (tag) {
      if (/^<br\s*\/?>$/i.test(tag[0])) push(" ");
      else {
        const marker = checkboxMarker(tag[0]);
        if (marker) {
          // Keep the marker its own word beside a label or other text; a task-list
          // marker already in the source is plain text and never reaches here.
          const before = i > 0 && !/\s/.test(cell[i - 1]!) ? " " : "";
          const after = cell[i + tag[0].length];
          push(`${before}${marker}${after !== undefined && !/\s/.test(after) ? " " : ""}`);
        }
      }
      i += tag[0].length;
      continue;
    }
    // Plain run up to the next construct opener.
    let end = i + 1;
    while (
      end < cell.length &&
      !"![<*~`$".includes(cell[end]!) &&
      cell[end] !== "_" &&
      !(cell[end] === "\\" && (cell[end + 1] === "(" || cell[end + 1] === "["))
    )
      end++;
    push(unescapePunctuation(cell.slice(i, end)));
    i = end;
  }
  return pieces;
}

/**
 * A cell as plain text: code keeps its text, a link reads `label
 * (destination)` when the destination adds information, images read as
 * their alt text.
 */
export function cellText(cell: string): string {
  let out = "";
  let openHref: string | undefined;
  let hrefText = "";
  const closeHref = () => {
    if (openHref !== undefined && openHref !== hrefText && openHref !== `mailto:${hrefText}`) out += ` (${openHref})`;
    openHref = undefined;
    hrefText = "";
  };
  for (const piece of inlinePieces(cell)) {
    if (piece.href !== openHref) { closeHref(); openHref = piece.href; }
    out += piece.text;
    if (openHref !== undefined) hrefText += piece.text;
  }
  closeHref();
  return out.replace(/\s+/g, " ").trim();
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A cell as HTML: code, links and emphasis keep their elements, everything else is escaped text. */
export function cellHtml(cell: string): string {
  let out = "";
  let openHref: string | undefined;
  const closeHref = () => { if (openHref !== undefined) { out += "</a>"; openHref = undefined; } };
  for (const piece of inlinePieces(cell)) {
    if (piece.href !== openHref) {
      closeHref();
      if (piece.href !== undefined) { out += `<a href="${escapeHtml(piece.href)}">`; openHref = piece.href; }
    }
    let html = escapeHtml(piece.text);
    if (piece.code) html = `<code>${html}</code>`;
    if (piece.strong) html = `<strong>${html}</strong>`;
    if (piece.emphasis) html = `<em>${html}</em>`;
    if (piece.deleted) html = `<del>${html}</del>`;
    out += html;
  }
  closeHref();
  return out;
}

/** The table as Markdown: its source segment, so code, links and escaped pipes round-trip exactly. */
export const tableMarkdown = (table: ParsedTable) => table.source.trim();

/**
 * A cell that a spreadsheet would read as a formula gets a leading
 * apostrophe, the standard CSV-injection guard; the apostrophe is the only
 * change, and only for cells starting (after spaces) with `=`, `+`, `-`,
 * `@`, or starting with a tab or carriage return.
 */
function guardFormula(text: string): string {
  return /^[\t\r]/.test(text) || /^\s*[=+\-@]/.test(text) ? `'${text}` : text;
}

/** RFC 4180 CSV: fields holding a comma, quote or line break are quoted, quotes double, rows end CRLF. */
export function tableCsv(table: ParsedTable): string {
  const field = (cell: string) => {
    const text = guardFormula(cellText(cell));
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [table.header, ...table.rows].map((row) => row.map(field).join(",")).join("\r\n");
}

/** Tab-separated text for spreadsheets: tabs and line breaks inside a cell become spaces. */
export function tableTsv(table: ParsedTable): string {
  const field = (cell: string) => guardFormula(cellText(cell).replace(/[\t\r\n]+/g, " "));
  return [table.header, ...table.rows].map((row) => row.map(field).join("\t")).join("\n");
}

/** The table as an HTML `<table>` for rich paste, alignments kept as text alignment. */
export function tableHtml(table: ParsedTable): string {
  const align = (a: TableAlignment) => (a ? ` style="text-align:${a}"` : "");
  const head = table.header.map((cell, i) => `<th${align(table.alignments[i] ?? null)}>${cellHtml(cell)}</th>`).join("");
  const body = table.rows.map((row) => `<tr>${row.map((cell, i) => `<td${align(table.alignments[i] ?? null)}>${cellHtml(cell)}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export type TableCopyFormat = "markdown" | "csv" | "html" | "spreadsheet";

/** The clipboard payload for one format: `html` also carries the plain-text fallback (the TSV form). */
export function tableCopyPayload(table: ParsedTable, format: TableCopyFormat): { text: string; html?: string } {
  switch (format) {
    case "markdown": return { text: tableMarkdown(table) };
    case "csv": return { text: tableCsv(table) };
    case "spreadsheet": return { text: tableTsv(table) };
    case "html": return { text: tableTsv(table), html: tableHtml(table) };
  }
}
