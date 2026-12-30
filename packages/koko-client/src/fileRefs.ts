/**
 * File references an agent writes as inline code (`src/main.rs`, `lib.rs:42`,
 * `app.ts#L10`) read as file links once the daemon confirms the file exists in
 * the thread's workspace (`threads.files.resolve`). A bare absolute path in
 * running text does the same once the daemon confirms it names a file this
 * client can open (`threads.files.outside`, which also places workspace
 * files). A bare `http(s)://` URL in a code span is a link straight away, as
 * a bare URL in running text is.
 */

import { TEXT_ATTACHMENT_NAMES } from "./mediaTypes.ts";

/** One inline code span that might name a file. */
export interface FileRefCandidate {
  /** The span's text as written. */
  text: string;
  /** The path to resolve, without its line suffix. */
  path: string;
  line?: number;
}

// No spaces, no scheme; a letter somewhere; a directory or an extension.
const PATH = /^(?![a-z][a-z0-9+.-]*:\/\/)(?=[^\s`]*[A-Za-z])[^\s`<>"'|*?]{1,300}$/i;
const LOCATION = /(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/;
const URL_ONLY = /^https?:\/\/[^\s`<>]+$/i;
const CODE_SPAN = /(`+)([^`\n]+?)\1(?!`)/g;

/** The path and line an inline code span names, or null when it cannot be a file reference. */
export function fileRefCandidate(text: string): FileRefCandidate | null {
  const value = text.trim();
  if (value !== text || !PATH.test(value)) return null;
  const location = LOCATION.exec(value);
  const path = location ? value.slice(0, location.index) : value;
  const line = location ? Number(location[1] ?? location[2]) : undefined;
  // A directory, an extension, or a well-known extensionless file name
  // (`Gemfile`, `Pipfile`, `Tiltfile`, `NOTICE`, a version-pin dotfile);
  // trailing dots and slashes are prose or folders. The daemon still has
  // to confirm the file exists before any of these becomes a link.
  const wellKnown = TEXT_ATTACHMENT_NAMES.includes(path.toLowerCase());
  if (!path || /[./]$/.test(path) || !(wellKnown || /\//.test(path) || /\.[A-Za-z0-9]{1,12}$/.test(path))) return null;
  // `1.2.3`, `v2.0` and `e.g.` are not files.
  if (!/\//.test(path) && /^v?\d+(\.\d+)+$/i.test(path)) return null;
  return { text, path, ...(line && Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}

/**
 * The fence in force after `line`, when the line is fenced code or a fence
 * boundary, or null when it is prose. A closing fence carries no info string,
 * so an inner example fence with a language tag stays code, and a backtick
 * fence whose info string holds a backtick is prose, not an opening fence.
 */
function fenceAfter(line: string, fence: string | null): { fence: string | null } | null {
  const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (fence) {
    const closes = marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim();
    return { fence: closes ? null : fence };
  }
  if (!marker || (marker[1]![0] === "`" && marker[2]!.includes("`"))) return null;
  return { fence: marker[1]! };
}

/**
 * Rewrite each line outside fenced code with `rewrite(span)` for every inline
 * code span that is not already inside a link's text. `rewrite` returns the
 * replacement Markdown or null to keep the span.
 */
function eachCodeSpan(markdown: string, rewrite: (span: string, ticks: string) => string | null): string {
  let fence: string | null = null;
  return markdown.split("\n").map((line) => {
    const boundary = fenceAfter(line, fence);
    if (boundary) { fence = boundary.fence; return line; }
    if (!line.includes("`")) return line;
    let out = "", last = 0, depth = 0;
    for (const match of line.matchAll(CODE_SPAN)) {
      const index = match.index ?? 0;
      const before = line.slice(last, index);
      // An open `[` means this span is (part of) a link's text already.
      for (const char of before.replace(/\\./g, "")) depth = char === "[" ? depth + 1 : char === "]" ? Math.max(0, depth - 1) : depth;
      const replaced = depth === 0 ? rewrite(match[2]!, match[1]!) : null;
      out += before + (replaced ?? match[0]);
      last = index + match[0].length;
    }
    return out + line.slice(last);
  }).join("\n");
}

/**
 * Every distinct path the answer's inline code might name, in order, for one resolve call.
 * A span with a line suffix contributes its exact text first: a file whose name
 * literally ends in `:number` (or `#Lnumber`) wins over the shortened path.
 */
export function fileRefCandidates(markdown: string): string[] {
  if (!markdown.includes("`")) return [];
  const paths = new Set<string>();
  eachCodeSpan(markdown, (span) => {
    const candidate = URL_ONLY.test(span) ? null : fileRefCandidate(span);
    if (candidate) {
      if (candidate.text !== candidate.path) paths.add(candidate.text);
      paths.add(candidate.path);
    }
    return null;
  });
  return [...paths];
}

const destination = (target: string) => `<${target.replace(/%/g, "%25").replace(/[<>]/g, encodeURIComponent)}>`;

/**
 * A destination for a file whose name itself ends in a line suffix. The suffix
 * separator is percent-encoded so the chat link parser reads the whole name as
 * the path instead of splitting off a line.
 */
function exactDestination(file: string): string {
  const encoded = file.replace(/%/g, "%25").replace(/[<>]/g, encodeURIComponent);
  const location = LOCATION.exec(encoded);
  if (!location) return `<${encoded}>`;
  const separator = encoded[location.index] === ":" ? "%3A" : "%23";
  return `<${encoded.slice(0, location.index)}${separator}${encoded.slice(location.index + 1)}>`;
}

/**
 * The answer with each inline code span that names a resolved file (or holds
 * only a bare `http(s)://` URL) turned into a link around the same code span.
 * `resolved(path)` returns the workspace path the daemon confirmed, or
 * null/undefined to leave the span as code.
 */
export function linkifyFileRefs(markdown: string, resolved: (path: string) => string | null | undefined): string {
  if (!markdown.includes("`")) return markdown;
  return eachCodeSpan(markdown, (span, ticks) => {
    const code = `${ticks}${span}${ticks}`;
    if (URL_ONLY.test(span)) return `[${code}](<${span}>)`;
    const candidate = fileRefCandidate(span);
    if (!candidate) return null;
    // An exact file beats the line reading: `report.md:42` on disk opens as itself.
    if (candidate.text !== candidate.path) {
      const exact = resolved(candidate.text);
      if (exact) return `[${code}](${exactDestination(exact)})`;
    }
    const file = resolved(candidate.path);
    if (!file) return null;
    return `[${code}](${destination(candidate.line ? `${file}#L${candidate.line}` : file)})`;
  });
}

/** Most distinct bare absolute paths one reply asks the daemon about, as with absolute Markdown links. */
export const MAX_BARE_PATHS = 20;

// A bare absolute path: Unix (`/home/me/app.ts`) or a Windows drive
// (`C:\Users\me\app.ts`, `C:/Users/me/app.ts`), with an optional `:line` /
// `#Lline` suffix. No spaces (those paths link as Markdown links or code
// spans, as today), and prose punctuation ends the path: commas, semicolons
// and colons join two paths, a sentence period or closing parenthesis is not
// part of it; a balanced `(…)` or `[…]` in a name (`a(b).ts`, `[id]/page.ts`)
// is part of it. The daemon still has to confirm the file exists and opens from
// this client before any of these becomes a link, so prose that merely looks
// like a path (`/api/health`) stays plain when no such file is there.
const BARE_PATH = /(?:[A-Za-z]:[\\/]|\/(?![/\s]))(?:[^\s<>"'`|*?()[\]{},;:!#^。、「」『』【】〈〉《》）？！：；“”‘’]+|\([^()\s]*\)|\[[^\[\]\s]*\])+(?:(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)(?![A-Za-z0-9_]))?/g;
const BARE_BOUNDARY = /[\s([{"'“‘«*_>=,;:|—–-]/;

interface BarePath {
  /** The path as written, with any line suffix, without trailing prose punctuation. */
  text: string;
  /** The path to confirm, without its line suffix. */
  path: string;
  line?: number;
}

function barePath(raw: string, before: string | undefined): BarePath | null {
  const location = LOCATION.exec(raw);
  const line = location ? Number(location[1] ?? location[2]) : undefined;
  let path = location ? raw.slice(0, location.index) : raw;
  // A sentence period, an ellipsis, or a folder's trailing slash is prose;
  // a closing emphasis underscore is too when the path opened with one.
  path = path.replace(/[./\\]+$/, "");
  if (before === "_" && path.endsWith("_")) path = path.slice(0, -1).replace(/[./\\]+$/, "");
  if (!path || path.length > 300 || !/[A-Za-z]/.test(path)) return null;
  const segments = path.split(/[\\/]/).filter(Boolean);
  const last = segments.at(-1) ?? "";
  if (!last || last === "." || last === "..") return null;
  // `/panduan` is a route until proven otherwise; a lone root file needs an
  // extension or a well-known name, as an inline code span does.
  const wellKnown = TEXT_ATTACHMENT_NAMES.includes(last.toLowerCase());
  if (segments.length < 2 && !(wellKnown || /\.[A-Za-z0-9]{1,12}$/.test(last))) return null;
  const text = path + (location ? raw.slice(location.index) : "");
  return { text, path, ...(line && Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}

/** The end of the Markdown link or image starting at `start` (`[` or `![`), or -1 when it is not one. */
function linkEnd(line: string, start: number): number {
  let i = start + (line[start] === "!" ? 2 : 1);
  let depth = 1;
  // Bounded lookahead: a label or destination longer than this is not treated
  // as a link, so bracket-heavy prose cannot make the scan quadratic.
  const limit = Math.min(line.length, start + 2048);
  for (; i < limit; i++) {
    const char = line[i]!;
    if (char === "\\") { i++; continue; }
    if (char === "`") {
      let ticks = 0;
      while (line[i + ticks] === "`") ticks++;
      const close = line.slice(i + ticks, limit).indexOf("`".repeat(ticks));
      if (close >= 0) { i = i + ticks + close + ticks - 1; continue; }
    }
    if (char === "[") depth++;
    else if (char === "]" && --depth === 0) break;
  }
  if (depth !== 0) return -1;
  i++;
  if (line[i] === "[") {
    const close = line.slice(i + 1, limit).indexOf("]");
    return close >= 0 ? i + 1 + close + 1 : -1;
  }
  if (line[i] !== "(") return -1;
  depth = 1;
  for (i++; i < limit; i++) {
    const char = line[i]!;
    if (char === "\\") { i++; continue; }
    if (char === "<") {
      const close = line.slice(i + 1, limit).indexOf(">");
      if (close >= 0) { i = i + 1 + close; continue; }
    }
    if (char === '"' || char === "'") {
      const close = line.slice(i + 1, limit).indexOf(char);
      if (close >= 0) { i = i + 1 + close; continue; }
    }
    if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Rewrite each line outside fenced code with `rewrite(stretch, before)` for
 * every stretch of prose that is not already a code span, a Markdown link or
 * image, an autolink or HTML tag, display math, or a reference definition.
 * `before` is the character just before the stretch, for boundary checks.
 */
function eachProseStretch(markdown: string, rewrite: (stretch: string, before: string | undefined) => string): string {
  let fence: string | null = null;
  return markdown.split("\n").map((line) => {
    const boundary = fenceAfter(line, fence);
    if (boundary) { fence = boundary.fence; return line; }
    // A reference or footnote definition is not rendered; its destination is not prose.
    if (/^ {0,3}(?:> ?)*\[[^\]\n]+\]:/.test(line)) return line;
    let out = "", plain = 0, i = 0;
    const flush = (end: number) => { out += rewrite(line.slice(plain, end), plain > 0 ? line[plain - 1] : undefined); };
    while (i < line.length) {
      const char = line[i]!;
      let end = -1;
      if (char === "`") {
        let ticks = 0;
        while (line[i + ticks] === "`") ticks++;
        const close = line.slice(i + ticks, i + 2048).indexOf("`".repeat(ticks));
        if (close >= 0) end = i + ticks + close + ticks;
      } else if (char === "[" || (char === "!" && line[i + 1] === "[")) {
        end = linkEnd(line, i);
      } else if (char === "<") {
        const tag = /^<\/?[A-Za-z][^>\n]*>|^<[^>\s\n]+>/.exec(line.slice(i, i + 2048));
        if (tag) end = i + tag[0].length;
      } else if (line.startsWith("$$", i) || line.startsWith("\\[", i) || line.startsWith("\\(", i)) {
        const close = line.slice(i + 2, i + 8192).indexOf(line[i] === "$" ? "$$" : line[i + 1] === "[" ? "\\]" : "\\)");
        if (close >= 0) end = i + 2 + close + 2;
      }
      if (end < 0) { i++; continue; }
      flush(i);
      out += line.slice(i, end);
      i = plain = end;
    }
    flush(line.length);
    return out;
  }).join("\n");
}

/** Every bare absolute path in one prose stretch, in order. */
function barePathsIn(stretch: string, before: string | undefined): (BarePath & { index: number; raw: string })[] {
  const found: (BarePath & { index: number; raw: string })[] = [];
  for (const match of stretch.matchAll(BARE_PATH)) {
    const index = match.index ?? 0;
    const prev = index > 0 ? stretch[index - 1] : before;
    // Glued to a word, a relative path, a URL, or a `file:` URI: not bare prose.
    if (prev !== undefined && !BARE_BOUNDARY.test(prev)) continue;
    if (/(?:^|[^A-Za-z0-9])file:$/i.test(stretch.slice(0, index))) continue;
    const candidate = barePath(match[0], prev);
    if (candidate) found.push({ ...candidate, index, raw: match[0] });
  }
  return found;
}

/** Every distinct bare absolute path the answer's prose might name, in order, at most `MAX_BARE_PATHS`. */
export function bareAbsolutePathCandidates(markdown: string): string[] {
  if (!markdown.includes("/") && !markdown.includes("\\")) return [];
  const paths = new Set<string>();
  eachProseStretch(markdown, (stretch, before) => {
    for (const candidate of barePathsIn(stretch, before)) {
      if (paths.size < MAX_BARE_PATHS) paths.add(candidate.path);
    }
    return stretch;
  });
  return [...paths];
}

/**
 * The answer with each bare absolute path the daemon confirmed (see
 * `bareAbsolutePathCandidates`) turned into a link around the path as
 * written. `confirmed(path)` returns what the link opens (a workspace path,
 * or the absolute path outside it), or null/undefined to leave the path as
 * plain text: a missing file, or one this client cannot open.
 */
export function linkifyBareAbsolutePaths(markdown: string, confirmed: (path: string) => string | null | undefined): string {
  if (!markdown.includes("/") && !markdown.includes("\\")) return markdown;
  const linked = new Set<string>();
  return eachProseStretch(markdown, (stretch, before) => {
    const candidates = barePathsIn(stretch, before);
    if (!candidates.length) return stretch;
    let out = "", last = 0;
    for (const candidate of candidates) {
      const file = linked.has(candidate.path) || linked.size < MAX_BARE_PATHS ? confirmed(candidate.path) : null;
      if (!file) continue;
      linked.add(candidate.path);
      const label = candidate.text.replace(/([\\[\]])/g, "\\$1");
      const target = candidate.line ? `${file}#L${candidate.line}` : file;
      // A Windows separator would escape the next character in the destination;
      // the forward-slash spelling opens the same file.
      const encoded = target.replace(/\\/g, "/").replace(/%/g, "%25").replace(/[<>]/g, encodeURIComponent);
      out += stretch.slice(last, candidate.index) + `[${label}](<${encoded}>)`;
      last = candidate.index + candidate.text.length;
    }
    return out + stretch.slice(last);
  });
}
