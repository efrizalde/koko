import { parseThreadLink } from "./forkMachine.ts";
import { parseKokoMention } from "./userInput.ts";
import { parsePromptLink, type PromptLink } from "./promptLinks.ts";

/** Chat destinations are resolved on the connected computer, never by the OS URL opener. */
export type ChatLink =
  | { kind: "external"; url: string }
  | { kind: "file"; path: string; line?: number }
  | { kind: "anchor"; id: string }
  | { kind: "koko"; target: KokoRefTarget; id: string }
  /** `koko://thread/<machine>/<thread>`: a thread, on the machine that holds it (absent: the one the reader is on). `text` prefills its draft, never sends. */
  | { kind: "thread"; threadId: string; machineId?: string; text?: string; removedInvisible?: number; seq?: number }
  | { kind: "folder"; path: string }
  /** `koko://prompt?text=...`: a prefilled new-thread draft, never auto-sent (#45). */
  | ({ kind: "prompt" } & PromptLink)
  /** `host` names an unrecognized `koko://<host>` so the refusal can say which host was refused (#45). */
  | { kind: "unsupported"; host?: string };

/** What a `koko://<target>/<id>` reference points at: a note or a task of the connected computer. */
export type KokoRefTarget = "note" | "task";
export interface KokoRef { target: KokoRefTarget; id: string }

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const KOKO_REF_HREF = new RegExp(`^(?:koko|koko)://(note|task)/(${UUID})/?$`, "i");
// A URI written in running text. It must not continue a word, path or URL, and
// it ends where the id ends, so trailing punctuation stays outside.
const KOKO_REF_TEXT = new RegExp(`(?<![\\w/:.@-])(?:koko|koko)://(note|task)/(${UUID})/?(?![\\w-])`, "gi");

/** The note or task a `koko://note/<id>` / `koko://task/<id>` href names, or null. Ids are UUIDs; nothing else passes. */
export function kokoRef(href: string): KokoRef | null {
  let value = href.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  const match = KOKO_REF_HREF.exec(value);
  return match ? { target: match[1]!.toLowerCase() as KokoRefTarget, id: match[2]!.toLowerCase() } : null;
}

export const kokoRefKey = (ref: KokoRef): string => `${ref.target}:${ref.id}`;

/** Text split into plain runs and bare `koko://…` references, in order. */
export function splitKokoRefs(text: string): ({ text: string } | { text: string; ref: KokoRef })[] {
  const parts: ({ text: string } | { text: string; ref: KokoRef })[] = [];
  let last = 0;
  for (const match of text.matchAll(KOKO_REF_TEXT)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ text: text.slice(last, index) });
    parts.push({ text: match[0], ref: { target: match[1]!.toLowerCase() as KokoRefTarget, id: match[2]!.toLowerCase() } });
    last = index + match[0].length;
  }
  if (!parts.length) return [{ text }];
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/**
 * Every note or task a Markdown message references, as a Markdown link, a bare
 * URI or inline code. Fenced code blocks show source, not chips, so they do not count.
 */
export function kokoRefsIn(markdown: string | null | undefined): KokoRef[] {
  if (!markdown || !/koko:\/\//i.test(markdown)) return [];
  const outside: string[] = [];
  let fence: { char: string; size: number } | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.size && !line.slice(marker[0].length).trim()) fence = null;
      continue;
    }
    if (marker) { fence = { char: marker[1]![0]!, size: marker[1]!.length }; continue; }
    outside.push(line);
  }
  const found = new Map<string, KokoRef>();
  for (const match of outside.join("\n").matchAll(new RegExp(`(?<![\\w/:.@-])(?:koko|koko)://(note|task)/(${UUID})(?![0-9a-z-])`, "gi"))) {
    const ref = { target: match[1]!.toLowerCase() as KokoRefTarget, id: match[2]!.toLowerCase() };
    found.set(kokoRefKey(ref), ref);
  }
  return [...found.values()];
}

/**
 * A second file URI after a separator: a comma, semicolon or whitespace, raw or percent-encoded. The separator is
 * required, so a path whose directory merely looks like a scheme (`/work/file://cache/a.ts`) is kept whole.
 */
const PACKED_FILE = /(?:[,;\s]|%(?:2C|3B|20|09))+file:\/\//i;

/**
 * The first file of a destination that packs several (`file:///a.ts#L3,file:///b.ts`), with its own line anchor; any
 * other destination unchanged. Models sometimes write one link for several files, and the packed whole names no file.
 * Only file URIs and paths are cut: a web URL's query may hold such text and stays as written.
 */
function firstPackedFile(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^file:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return value;
  const packed = PACKED_FILE.exec(value);
  return packed && packed.index > 0 ? value.slice(0, packed.index) : value;
}

/** Hosts a `koko://` link may name. A known host with a bad shape stays a plain refusal. */
const KOKO_HOSTS = new Set(["prompt", "thread", "note", "task", "folder", "asset", "project", "model", "computer", "browser", "pair", "join", "secret", "anchor", "dev-kit"]);

/** The refusal for a link naming a host Koko does not know, naming that host. */
export function kokoLinkRefusal(host: string): string {
  const shown = host.length > 48 ? `${host.slice(0, 47)}…` : host;
  return `This link names the host "${shown}", which Koko does not know. Nothing was opened.`;
}

export function chatLink(href: string, basePath?: string): ChatLink {
  let value = href.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return { kind: "unsupported" };
  value = firstPackedFile(value);
  if (/^(https?:\/\/|mailto:)/i.test(value)) return { kind: "external", url: value };
  const reference = kokoRef(value);
  if (reference) return { kind: "koko", ...reference };
  const mention = parseKokoMention(value);
  if (mention?.kind === "folder") return { kind: "folder", path: mention.path };
  const prompt = parsePromptLink(value);
  if (prompt) return { kind: "prompt", ...prompt };
  const thread = parseThreadLink(value);
  if (thread) return { kind: "thread", threadId: thread.threadId, ...(thread.machineId ? { machineId: thread.machineId } : {}), ...(thread.text ? { text: thread.text, removedInvisible: thread.removedInvisible ?? 0 } : {}), ...(thread.seq ? { seq: thread.seq } : {}) };
  if (/^koko:\/\//i.test(value)) {
    try {
      const host = new URL(value).hostname.toLowerCase();
      if (host && !KOKO_HOSTS.has(host)) return { kind: "unsupported", host };
    } catch { /* fall through to the plain refusal below */ }
  }
  if (value.startsWith("#")) {
    try { return { kind: "anchor", id: decodeURIComponent(value.slice(1)) }; }
    catch { return { kind: "unsupported" }; }
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.hostname && url.hostname !== "localhost") return { kind: "unsupported" };
      value = url.pathname + url.hash;
      if (/^\/[a-z]:\//i.test(value)) value = value.slice(1);
    } catch { return { kind: "unsupported" }; }
  } else if ((!/^[a-z]:[\\/]/i.test(value) && /^[a-z][a-z0-9+.-]*:/i.test(value) && !/:\d+(?::\d+)?$/.test(value)) || value.startsWith("//")) {
    return { kind: "unsupported" };
  }
  const location = /(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/.exec(value);
  const line = location ? Number(location[1] ?? location[2]) : undefined;
  if (location) value = value.slice(0, location.index);
  // A heading fragment or query after the file name (`guide.md#setup`,
  // `guide.md?plain=1`) names a place in the file, not part of its path:
  // keeping it makes the open look for a file that does not exist. Only a
  // suffix in the last segment goes, so a `#` in a folder name stays, and
  // an encoded `%23` still names a literal hash in the file name.
  value = value.replace(/(\.[A-Za-z0-9]+)[#?][^/\\]*$/, "$1");
  try { value = decodeURIComponent(value); } catch { return { kind: "unsupported" }; }
  if (!value || /[\u0000-\u001f\u007f]/.test(value) || value.startsWith("//")) return { kind: "unsupported" };
  // A relative link in a file preview is relative to that file's directory.
  if (basePath && !/^(?:\/|[a-z]:[\\/])/i.test(value)) {
    const directory = basePath.replace(/\\/g, "/").replace(/[^/]*$/, "");
    value = directory + value;
  }
  return { kind: "file", path: value, ...(line && Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}
