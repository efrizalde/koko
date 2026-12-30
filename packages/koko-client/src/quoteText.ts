// A quoted message as composer text (#290), shared by the clients that seed
// a composer with a whole message (mobile's long-press Quote and New chat).
// The desktop's citation chips serialize the same way (`composer/quotes.ts`):
// attributed, blockquoted, capped, so quoted material cannot pass as a fresh
// instruction.

export type QuoteRole = "user" | "assistant";

/** The same cap the desktop citation chip applies. */
export const MAX_QUOTE_CHARS = 4000;

/**
 * Text cut at the cap, whole characters only: a character stored as a
 * surrogate pair that straddles the cap is left out whole instead of
 * keeping its first half. Text at or under the cap returns untouched.
 */
export function capQuoteChars(text: string): string {
  if (text.length <= MAX_QUOTE_CHARS) return text;
  let end = MAX_QUOTE_CHARS;
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return text.slice(0, end).trimEnd();
}

/** The quote as it lands in the composer: attributed, blockquoted, capped. */
export function serializeQuoteText(selected: string, role: QuoteRole): string {
  const trimmed = selected.trim();
  const truncated = trimmed.length > MAX_QUOTE_CHARS;
  const text = capQuoteChars(trimmed);
  const whose = role === "user" ? "my own earlier message" : "the assistant's earlier reply";
  const head = truncated ? `Quoting part of ${whose} (selection truncated):` : `Quoting ${whose}:`;
  const body = text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
  return `${head}\n${body}`;
}

// ---- file line quotes (#411) ----

/** The most lines one file quote keeps; a longer selection is capped and says so. */
export const MAX_FILE_QUOTE_LINES = 200;

/** Where a file quote came from: the path as shown and its 1-based line range. */
export interface FileQuoteSource {
  path: string;
  startLine: number;
  endLine: number;
}

const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  rs: "rust", py: "python", rb: "ruby", go: "go", java: "java", kt: "kotlin", swift: "swift",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", php: "php", sh: "bash",
  bash: "bash", zsh: "bash", fish: "fish", ps1: "powershell", sql: "sql", html: "html",
  css: "css", scss: "scss", json: "json", jsonc: "jsonc", yaml: "yaml", yml: "yaml",
  toml: "toml", md: "markdown", mdx: "mdx", xml: "xml", svg: "xml", lua: "lua", r: "r",
  ex: "elixir", exs: "elixir", erl: "erlang", hs: "haskell", ml: "ocaml", scala: "scala",
  pl: "perl", dart: "dart", vue: "vue", svelte: "svelte", dockerfile: "dockerfile",
  makefile: "makefile", gradle: "groovy", tf: "terraform", proto: "proto", graphql: "graphql",
};

/** The fence language for a path, or "" when the extension names none. */
export function fileQuoteLanguage(path: string): string {
  const name = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
  if (name === "makefile") return "makefile";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? LANGUAGES[name.slice(dot + 1)] ?? "" : "";
}

/**
 * A file selection capped for quoting: at most `MAX_FILE_QUOTE_LINES` lines
 * and `MAX_QUOTE_CHARS` characters, indentation kept. `endLine` moves to the
 * last line actually kept when either cap cuts; `truncated` says a cap cut
 * something, so the chip and the sent note can both show it.
 */
export function capFileQuoteText(
  selected: string,
  startLine: number,
  endLine: number,
): { text: string; truncated: boolean; endLine: number } {
  const lines = selected.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  let truncated = false;
  let keptEnd = Math.max(startLine, endLine);
  let kept = lines;
  if (lines.length > MAX_FILE_QUOTE_LINES) {
    kept = lines.slice(0, MAX_FILE_QUOTE_LINES);
    keptEnd = startLine + kept.length - 1;
    truncated = true;
  }
  let text = kept.join("\n");
  if (text.length > MAX_QUOTE_CHARS) {
    text = capQuoteChars(text);
    // The character cap can cut lines the line cap kept whole, so the range
    // ends at the last line still present instead of naming dropped lines.
    keptEnd = Math.min(keptEnd, startLine + text.split("\n").length - 1);
    truncated = true;
  }
  return { text, truncated, endLine: keptEnd };
}

/** The chip / bar label for a file quote: `src/a.ts:3-5`, one line as `src/a.ts:3`. */
export function fileQuoteLabel(source: FileQuoteSource): string {
  return source.endLine > source.startLine
    ? `${source.path}:${source.startLine}-${source.endLine}`
    : `${source.path}:${source.startLine}`;
}

/**
 * One file quote as it is sent: a header naming the file and range (the
 * inline-code `path#Lstart-Lend` reads back as a file link to those lines),
 * the excerpt fenced in the file's language so chat renders it highlighted
 * and distinct from a quoted reply, a truncation note when capped, then the
 * user's comment in their own voice. The fence outgrows any backtick run in
 * the excerpt, so quoted code cannot close it early.
 */
export function serializeFileQuote(quote: FileQuoteSource & {
  text: string;
  truncated?: boolean;
  comment?: string;
}): string {
  const { path, startLine, endLine } = quote;
  const anchor = endLine > startLine ? `#L${startLine}-L${endLine}` : `#L${startLine}`;
  const range = endLine > startLine ? `lines ${startLine}-${endLine}` : `line ${startLine}`;
  const longestRun = Math.max(0, ...[...quote.text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const parts = [
    `Quoting \`${path}${anchor}\` (${range}):`,
    `${fence}${fileQuoteLanguage(path)}`,
    quote.text,
    fence,
  ];
  if (quote.truncated) parts.push("(selection truncated)");
  if (quote.comment?.trim()) parts.push("", quote.comment.trim());
  return parts.join("\n");
}

/** A sent message split around its file quotes, for highlighted rendering. */
export type FileQuoteSegment =
  | { kind: "text"; text: string }
  | {
      kind: "file-quote";
      path: string;
      startLine: number;
      endLine: number;
      language: string;
      code: string;
      truncated: boolean;
    };

const FILE_QUOTE_HEAD = /^Quoting `([^`\n]+)#L(\d+)(?:-L(\d+))?` \((?:line|lines) \d+(?:-\d+)?\):$/;

/**
 * Split a sent message into plain text and the file quotes `serializeFileQuote`
 * wrote, so chat can render each excerpt highlighted under its file/range
 * header (tapping it returns to those lines) instead of as raw fence text.
 * Anything that does not parse exactly stays plain text.
 */
export function splitFileQuotes(text: string): FileQuoteSegment[] {
  if (!text.includes("Quoting `")) return [{ kind: "text", text }];
  const lines = text.split("\n");
  const segments: FileQuoteSegment[] = [];
  let plain: string[] = [];
  const flush = () => {
    const joined = plain.join("\n").replace(/^\n+|\n+$/g, "");
    if (joined) segments.push({ kind: "text", text: joined });
    plain = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const head = FILE_QUOTE_HEAD.exec(lines[i]!);
    const fence = head ? /^(`{3,})([A-Za-z0-9#+.-]*)$/.exec(lines[i + 1] ?? "") : null;
    if (!head || !fence) {
      plain.push(lines[i]!);
      continue;
    }
    const close = lines.findIndex((line, j) => j > i + 1 && /^`+$/.test(line) && line.length >= fence[1]!.length);
    if (close < 0) {
      plain.push(lines[i]!);
      continue;
    }
    flush();
    const truncated = lines[close + 1] === "(selection truncated)";
    segments.push({
      kind: "file-quote",
      path: head[1]!,
      startLine: Number(head[2]),
      endLine: Number(head[3] ?? head[2]),
      language: fence[2] ?? "",
      code: lines.slice(i + 2, close).join("\n"),
      truncated,
    });
    i = truncated ? close + 1 : close;
  }
  flush();
  return segments.length ? segments : [{ kind: "text", text }];
}

// ---- terminal explain (#104) ----

/** Where a terminal selection ran, for the explain ask. */
export interface TerminalExplainSource {
  cwd: string;
  /** The last recorded command in that terminal (masked display form), when history has one. */
  command?: string;
  exitCode?: number | null;
}

/**
 * A terminal selection as an explain ask for the composer: the same shape the
 * desktop chip sends (context lines, blockquoted output, the ask last), capped
 * at `MAX_QUOTE_CHARS` with the omitted count stated. `totalChars` is the
 * trimmed selection length before any bridge-side cap, so the omitted count
 * stays honest when the caller only carried part of a huge selection. Null
 * when there is nothing to explain. Nothing sends until the person sends it.
 */
export function serializeTerminalExplain(
  source: TerminalExplainSource,
  selected: string,
  totalChars = selected.trim().length,
): { text: string; omittedChars: number } | null {
  const trimmed = selected.trim();
  if (!trimmed) return null;
  const capped = capQuoteChars(trimmed);
  const omittedChars = Math.max(0, totalChars - capped.length);
  const context = [
    `Working directory: ${source.cwd}`,
    ...(source.command ? [`Last recorded command in that terminal: ${source.command}`] : []),
    ...(source.exitCode != null ? [`Exit code: ${source.exitCode}`] : []),
    ...(omittedChars > 0 ? [`Selection truncated: ${omittedChars} character${omittedChars === 1 ? "" : "s"} omitted.`] : []),
  ];
  const parts = [
    "Terminal output I selected:",
    ...context,
    "",
    ...capped.split("\n").map((line) => `> ${line}`),
    "",
    "Explain this terminal output: what happened, and what I should do next.",
  ];
  return { text: parts.join("\n"), omittedChars };
}
