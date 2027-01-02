/**
 * Links to files by absolute path. Most name a file in the thread's workspace; some name a file outside it (an agent's
 * scratchpad), which only the desktop on the daemon's machine can open (`threads.files.outside`). A client that cannot
 * open one shows its link as plain text instead of failing after the click.
 */
import { chatLink } from "./chatLinks.ts";

// A destination may carry a title (`[plan](/tmp/plan.md "Plan")`) and balanced
// parentheses (`/tmp/a_(b).md`): both are one link, so both read whole here
// instead of the title hiding the link or the first `)` cutting its path.
const LINK = /(?<!!)\[([^\]\n]*)\]\(\s*(<(?:\\.|[^<>\n])+>|(?:\\.|[^\s()]|\((?:\\.|[^\s()])*\))+)(?:\s+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\((?:\\.|[^()\\\n])*\)))?\s*\)/g;
const ABSOLUTE = /^(?:\/|[a-z]:[\/])/i;
const MAX_PATHS = 20;

/**
 * Apply `rewrite` to the parts of a line outside inline code spans. A code span is source text, so a link written
 * inside one stays as written. A backtick run with no matching run after it is literal text, and an escaped
 * backtick opens nothing.
 */
function outsideInlineCode(line: string, rewrite: (part: string) => string): string {
  let out = "";
  let plainStart = 0;
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") { index += 1; continue; }
    let end = index;
    while (end < line.length && line[end] === "`") end += 1;
    const ticks = end - index;
    let slashes = 0;
    for (let at = index - 1; at >= 0 && line[at] === "\\"; at -= 1) slashes += 1;
    if (slashes % 2 === 1) { index = end; continue; }
    let close = -1;
    for (let at = end; at < line.length;) {
      if (line[at] !== "`") { at += 1; continue; }
      let runEnd = at;
      while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
      if (runEnd - at === ticks) { close = at; break; }
      at = runEnd;
    }
    if (close === -1) { index = end; continue; }
    out += rewrite(line.slice(plainStart, index));
    out += line.slice(index, close + ticks);
    index = close + ticks;
    plainStart = index;
  }
  return out + rewrite(line.slice(plainStart));
}

/** Rewrite each Markdown link outside fenced and inline code whose destination is an absolute file path; `rewrite` returns the replacement or null. */
function eachFileLink(markdown: string, rewrite: (text: string, path: string) => string | null): string {
  let fence: string | null = null;
  return markdown.split("\n").map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !line.slice(marker[0].length).trim()) fence = null;
      return line;
    }
    if (marker) { fence = marker[1]!; return line; }
    if (!line.includes("](")) return line;
    return outsideInlineCode(line, (part) => part.replace(LINK, (whole, text: string, destination: string) => {
      // Markdown escapes in a destination name the literal character (`\(`
      // is a parenthesis in the path), the same reading the renderer gives.
      const link = chatLink(destination.replace(/\\([!"#$%&'()*+,\-./:;<=>?@\[\\\]^_`{|}~])/g, "$1"));
      return link.kind === "file" && ABSOLUTE.test(link.path) ? rewrite(text, link.path) ?? whole : whole;
    }));
  }).join("\n");
}

/** The distinct absolute file paths the answer links to, at most 20, in order. */
export function absoluteFileLinks(markdown: string): string[] {
  if (!markdown.includes("](")) return [];
  const paths = new Set<string>();
  eachFileLink(markdown, (_, path) => { if (paths.size < MAX_PATHS) paths.add(path); return null; });
  return [...paths];
}

/** The answer with each link to one of `paths` shown as its text alone. */
export function unlinkFileLinks(markdown: string, paths: ReadonlySet<string>): string {
  if (!paths.size || !markdown.includes("](")) return markdown;
  return eachFileLink(markdown, (text, path) => (paths.has(path) ? text : null));
}
