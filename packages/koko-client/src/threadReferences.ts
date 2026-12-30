import { providerDisplayName, type Thread, type ThreadReferencePart } from "./types.ts";
import { parseThreadLink } from "./forkMachine.ts";

type ReferencedThread = Pick<Thread, "id" | "title" | "project_id"> &
  Partial<Pick<Thread, "provider" | "model" | "cwd" | "updated_at">>;

/** A picker selection retains its identity independently of the visible title. */
export interface ComposerThreadReference {
  token: string;
  part: ThreadReferencePart;
}

export function threadReferenceLabel(reference: Pick<ThreadReferencePart, "title">): string {
  return reference.title.replace(/\s+/g, " ").trim() || "Untitled thread";
}

/** How a thread's agent reads in pickers and references: the harness, and the model it runs when one is set. */
export function threadAgentLabel(thread: Pick<Thread, "provider" | "model">): string {
  const harness = providerDisplayName(thread.provider.kind);
  const model = thread.model?.trim();
  return model ? `${harness} · ${model}` : harness;
}

/** A thread's age in words ("now", "5m", "2h", "3d", "2w"), from its last update. */
export function threadAgeLabel(updatedAt: string, now: number = Date.now()): string {
  const then = Date.parse(updatedAt);
  if (!Number.isFinite(then)) return "";
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  // Twelve 30-day months end before a 365-day year, so 360 to 364 days
  // still reads in months instead of promoting to a year count of zero.
  if (days < 365) return `${months}mo`;
  return `${Math.floor(days / 365)}y`;
}

export function threadReferencePart(thread: ReferencedThread): ThreadReferencePart {
  return {
    type: "thread_reference",
    thread_id: thread.id,
    title: threadReferenceLabel(thread),
    project_id: thread.project_id,
    ...(thread.provider ? { agent: threadAgentLabel(thread as Pick<Thread, "provider" | "model">) } : {}),
    ...(thread.cwd ? { folder: thread.cwd } : {}),
  };
}

/** Display text only. The typed part carries the identifier on the wire. */
export function formatThreadReference(thread: Pick<Thread, "title">, projectName?: string): string {
  const label = threadReferenceLabel(thread);
  const project = projectName?.replace(/\s+/g, " ").trim();
  return `@${JSON.stringify(project ? `${label} · ${project}` : label)}`;
}

/** Avoid silently retargeting a selected token when two threads share a title. */
export function createComposerThreadReference(
  thread: ReferencedThread,
  existing: readonly ComposerThreadReference[],
  projectName?: string,
): ComposerThreadReference {
  const previous = existing.find((reference) => reference.part.thread_id === thread.id);
  if (previous) return previous;
  const used = new Set(existing.map((reference) => reference.token));
  let token = formatThreadReference(thread);
  if (used.has(token)) token = formatThreadReference(thread, projectName);
  const label = threadReferenceLabel(thread);
  let index = 2;
  while (used.has(token)) token = formatThreadReference({ title: `${label} (${index++})` }, projectName);
  return { token, part: threadReferencePart(thread) };
}

/**
 * The text "Copy reference" puts on the clipboard for a thread: its title and
 * id, the folder it works in, its agent, and its `koko://thread` link.
 * Pasting it into a composer inserts the thread chip.
 */
export function threadCopyReference(thread: Pick<Thread, "id" | "title" | "provider" | "model" | "cwd">, machineId?: string): string {
  const label = threadReferenceLabel(thread);
  const link = machineId ? `koko://thread/${machineId}/${thread.id}` : `koko://thread/${thread.id}`;
  return [`“${label}” (thread ${thread.id})`, `Folder: ${thread.cwd}`, `Agent: ${threadAgentLabel(thread)}`, link].join("\n");
}

/** One thread link found in pasted text, with the span it occupies. */
export interface PastedThreadLink {
  start: number;
  end: number;
  threadId: string;
  machineId?: string;
  /** The link's own words (a markdown label, or the copied title), when it has any. */
  title?: string;
  folder?: string;
  agent?: string;
}

/**
 * Every thread link in `text`: a bare `koko://thread/…`, a markdown link to
 * one, or a copied reference block (title line, `Folder:` and `Agent:` lines,
 * link). A block counts as one link spanning its lines, so pasting it leaves
 * no orphaned folder line behind.
 */
export function threadLinksInText(text: string): PastedThreadLink[] {
  const links: PastedThreadLink[] = [];
  const markdown = /\[([^\]\n]*)\]\((koko:\/\/thread\/[^)\s]+)\)/g;
  const covered: [number, number][] = [];
  let match: RegExpExecArray | null;
  while ((match = markdown.exec(text))) {
    const parsed = parseThreadLink(match[2]!);
    if (!parsed) continue;
    links.push({ start: match.index, end: match.index + match[0].length, threadId: parsed.threadId, ...(parsed.machineId ? { machineId: parsed.machineId } : {}), ...(match[1]?.trim() ? { title: match[1].trim().replace(/^From\s+/i, "") } : {}) });
    covered.push([match.index, match.index + match[0].length]);
  }
  const bare = /koko:\/\/thread\/[^\s)\]]+/g;
  while ((match = bare.exec(text))) {
    const start = match.index;
    const end = start + match[0].length;
    if (covered.some(([from, to]) => start >= from && end <= to)) continue;
    const parsed = parseThreadLink(match[0]);
    if (!parsed) continue;
    // A copied reference block: the title, Folder: and Agent: lines directly above the link.
    let blockStart = start;
    let title: string | undefined;
    let folder: string | undefined;
    let agent: string | undefined;
    const above = text.slice(0, start);
    const lines = above.split("\n");
    let at = lines.length - 1;
    // Only a link at the start of its line can close a copied reference block.
    if (lines[at] !== "") {
      links.push({ start, end, threadId: parsed.threadId, ...(parsed.machineId ? { machineId: parsed.machineId } : {}) });
      continue;
    }
    at--;
    const take = (pattern: RegExp): string | undefined => {
      if (at < 0) return undefined;
      // A block that went through a Windows app comes back with CRLF line ends.
      const found = pattern.exec(lines[at]!.replace(/\r$/, ""));
      if (!found) return undefined;
      blockStart -= lines[at]!.length + 1;
      at--;
      return found[1]?.trim() || undefined;
    };
    agent = take(/^Agent:\s*(.+)$/);
    folder = take(/^Folder:\s*(.+)$/);
    title = take(/^[“"](.+)[”"]\s*\(thread\s+[0-9a-f-]+\)$/i) ?? take(/^(.+?)\s*\(thread\s+[0-9a-f-]+\)$/i);
    links.push({
      start: blockStart,
      end,
      threadId: parsed.threadId,
      ...(parsed.machineId ? { machineId: parsed.machineId } : {}),
      ...(title ? { title } : {}),
      ...(folder ? { folder } : {}),
      ...(agent ? { agent } : {}),
    });
  }
  return links.sort((a, b) => a.start - b.start);
}
