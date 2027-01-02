// Pure note logic: ordering, change folding, search, and grouping for the list.
// Keep this file free of React and native imports so it stays unit-testable.
import type { NoteSummary, Project, Thread } from "./protocol";
import { scopeLabel } from "./scopeModel";
import { matchSearchText, prepareSearchQuery, prepareSearchText } from "../../../../packages/koko-client/src/searchText.ts";
import { capQuoteChars } from "../../../../packages/koko-client/src/quoteText.ts";

/** Matches RpcError CONFLICT from the daemon. */
export const NOTES_CONFLICT = -32004;
export const METHOD_NOT_FOUND = -32601;
export const AUTOSAVE_MS = 600;
export const UNDO_MS = 6000;

/**
 * What a row and a menu call a note: its title, else the first line of its
 * text (a note is never listed as a muted "Untitled" when it has words).
 */
export function noteTitle(note: Pick<NoteSummary, "title"> & { preview?: string }) {
  const title = note.title.trim();
  if (title) return title;
  const first = (note.preview ?? "")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+|>\s*)/, "").trim())
    .find(Boolean);
  return first || "Untitled";
}

/** No title, no text, no checklist: an abandoned note the list folds away (ux-app H3). */
export const isEmptyNote = (note: Pick<NoteSummary, "title" | "preview" | "checklist">) =>
  !note.title.trim() && !note.preview.trim() && !(note.checklist?.total ?? 0);

/** Who wrote a note: the agent thread's name, or you. */
export function noteAuthor(
  note: Pick<NoteSummary, "created_by_thread">,
  threads: readonly Pick<Thread, "id" | "title" | "coordinator_project_id">[],
): string {
  if (!note.created_by_thread) return "You";
  const thread = threads.find((item) => item.id === note.created_by_thread);
  return thread?.coordinator_project_id ? "Coordinator" : thread?.title?.trim() || "An agent";
}

/** "3/7" for notes with checklist items; nothing for no items or unreadable counts. */
export function checklistBadge(note: Pick<NoteSummary, "checklist">) {
  const { done, total } = note.checklist ?? { done: 0, total: 0 };
  if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total)) return "";
  return total > 0 && done >= 0 && done <= total ? `${done}/${total}` : "";
}

/** A selection excerpt, as opposed to a whole message: bounded, and code stays code (#312). */
export interface SavedExcerpt {
  /** Set when the selection came from a fenced code block: its language, "" when unnamed. */
  codeLanguage?: string;
  /** The saver's own words, kept between the quote and the link. */
  comment?: string;
}

/**
 * What "Save to note" writes for a message: the text as a quote, then a
 * "From <thread>" link naming the source message by seq, so opening it can
 * jump back to that message. Same shape desktop writes. A whole message
 * saves whole. An excerpt is bounded to the quote cap and says so when
 * shortened; a code excerpt keeps its fence inside the quote so the note
 * renders it as code, language included. An optional comment sits between
 * the quote and the link, after any shortened line, as desktop writes it.
 */
export function savedMessageMarkdown(
  text: string,
  threadTitle: string,
  threadId: string,
  seq?: number,
  excerpt?: SavedExcerpt,
): string {
  const trimmed = text.trim();
  const bounded = excerpt ? capQuoteChars(trimmed) : trimmed;
  const shortened = bounded.length < trimmed.length;
  let body = bounded;
  if (excerpt?.codeLanguage !== undefined) {
    const runs = bounded.match(/`+/g) ?? [];
    const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
    body = `${fence}${excerpt.codeLanguage}\n${bounded}\n${fence}`;
  }
  const quote = body
    .split("\n")
    .map((line) => (line.trim() ? `> ${line.trimEnd()}` : ">"))
    .join("\n");
  const label = threadTitle.replace(/\s+/g, " ").replace(/[\\[\]]/g, "\\$&").trim() || "Untitled thread";
  const anchor = seq && Number.isSafeInteger(seq) && seq > 0 ? `?seq=${seq}` : "";
  const note = shortened ? "\n\nExcerpt shortened." : "";
  const said = excerpt?.comment?.trim() ? `\n\n${excerpt.comment.trim()}` : "";
  return `${quote}${note}${said}\n\n[From ${label}](koko://thread/${threadId}${anchor})`;
}

/** Pinned first, then most recently edited. */
export function sortNotes(notes: NoteSummary[]) {
  return [...notes].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.updated_at.localeCompare(a.updated_at),
  );
}

/** Fold one `notes.changed` notification into the list. */
export function applyNoteChange(
  notes: NoteSummary[],
  change: { note?: NoteSummary | null; purged_id?: string | null },
) {
  if (change.purged_id)
    return notes.filter((note) => note.id !== change.purged_id);
  const next = change.note;
  if (!next) return notes;
  const index = notes.findIndex((note) => note.id === next.id);
  // Never replace a newer row with an older notification that arrived late.
  if (index >= 0 && notes[index]!.revision > next.revision) return notes;
  const rest = index >= 0 ? notes.filter((_, i) => i !== index) : notes;
  return sortNotes([...rest, next]);
}

export interface SearchHit {
  id: string;
  snippet: string;
}

/**
 * Titles and previews match instantly on the phone; the daemon's body search
 * adds notes whose match is further down. A body hit shows its snippet.
 */
export function filterNotes(
  notes: NoteSummary[],
  query: string,
  hits: SearchHit[] = [],
) {
  const prepared = prepareSearchQuery(query);
  if (!prepared.folded) return { notes, snippets: new Map<string, string>() };
  const localMatch = (note: NoteSummary) =>
    matchSearchText(prepareSearchText(note.title), prepared) !== null ||
    matchSearchText(prepareSearchText(note.preview), prepared) !== null;
  const snippets = new Map(hits.map((hit) => [hit.id, hit.snippet]));
  const matched = notes.filter((note) => localMatch(note) || (!note.deleted_at && snippets.has(note.id)));
  // A title or preview match reads better than a body snippet of the same note.
  for (const note of matched) if (localMatch(note)) snippets.delete(note.id);
  return { notes: matched, snippets };
}

/**
 * The notes a project filter keeps: Global notes, or every note of one project
 * (its own, its threads', pinned or deleted). `inSpace` decides "all".
 */
export function scopeNotes(
  notes: NoteSummary[],
  scope: string,
  inSpace: (projectId: string | null | undefined) => boolean,
) {
  if (scope === "all") return notes.filter((n) => inSpace(n.project_id));
  if (scope === "global") return notes.filter((n) => n.scope === "global");
  return notes.filter((n) => n.scope !== "global" && n.project_id === scope);
}

export interface NoteProjectChip {
  /** "all", "global", or a project id: the scope tapping the chip applies. */
  id: string;
  label: string;
}

/**
 * The Notes filter chips: All, Global, then each project with live (not
 * deleted) notes in the current space, ordered by name. The active scope
 * always keeps its chip, even when its project has emptied or sits in
 * another space, so the current filter never disappears from under the
 * reader. Free-chat notes keep their own Chats section, never a chip.
 */
export function noteProjectChips(
  notes: NoteSummary[],
  projects: Pick<Project, "id" | "name">[],
  scope: string,
  inSpace: (projectId: string | null | undefined) => boolean,
  isFreeChat: (projectId: string) => boolean,
): NoteProjectChip[] {
  const ids = new Set<string>();
  for (const note of notes) {
    if (note.deleted_at || note.scope === "global" || !note.project_id) continue;
    if (isFreeChat(note.project_id) || !inSpace(note.project_id)) continue;
    ids.add(note.project_id);
  }
  if (scope !== "all" && scope !== "global") ids.add(scope);
  const chips = [...ids]
    .map((id) => ({ id, label: scopeLabel(id, projects) }))
    .sort(
      (a, b) =>
        a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
        a.id.localeCompare(b.id),
    );
  return [{ id: "all", label: "All" }, { id: "global", label: "Global" }, ...chips];
}

/** A pinned card narrower than this (at the reader's text size) reads cramped. */
export const PINNED_CARD_MIN_WIDTH = 150;
/** The gallery's page inset and column gap, matching `space.lg` / `space.md`. */
export const PINNED_GALLERY_INSET = 16;
export const PINNED_GALLERY_GAP = 12;

/**
 * Pinned gallery columns for a content width: two, collapsing to one when
 * the width per card at the reader's text scale drops under the minimum
 * (large text on a narrow phone). Never more than two: pinned is a shortlist.
 */
export function pinnedGalleryColumns(contentWidth: number, textScale = 1): 1 | 2 {
  const scale = textScale > 0 ? textScale : 1;
  const card =
    (contentWidth - PINNED_GALLERY_INSET * 2 - PINNED_GALLERY_GAP) / 2;
  return card / scale >= PINNED_CARD_MIN_WIDTH ? 2 : 1;
}

/** Gallery rows of `columns` cards; a row's cards share the tallest height. */
export function pinnedGalleryRows<T>(items: readonly T[], columns: 1 | 2): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += columns)
    rows.push(items.slice(i, i + columns));
  return rows;
}

/**
 * What a pinned card shows under its title: the search snippet, else the
 * preview on one flowing line. An untitled note borrows its first line as
 * the title, so that line is not repeated at the preview's head.
 */
export function notePreviewText(
  note: Pick<NoteSummary, "title" | "preview">,
  snippet?: string,
) {
  const preview = (snippet ?? note.preview).replace(/\s+/g, " ").trim();
  if (snippet || note.title.trim()) return preview;
  // The borrowed title drops its line's markdown markers (a heading, a
  // checklist box, a quote) and keeps its own spacing, so compare against
  // the preview with the same markers dropped and spacing collapsed.
  const title = noteTitle(note).replace(/\s+/g, " ");
  const head = preview.replace(
    /^(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+|>\s*)/,
    "",
  );
  return head.startsWith(title)
    ? head.slice(title.length).replace(/^[\s·:;,-]+/, "")
    : preview;
}

export interface ProjectNotes {
  projectId: string;
  name: string;
  notes: NoteSummary[];
  threadNotes: NoteSummary[];
}
export interface NoteGroups {
  pinned: NoteSummary[];
  global: NoteSummary[];
  projects: ProjectNotes[];
  chats: NoteSummary[];
  deleted: NoteSummary[];
  /** Live notes with nothing in them, listed once as "3 empty notes". */
  empty: NoteSummary[];
}

/**
 * Sections for the list: Pinned, Global, one per project (project notes, then
 * thread notes), Chats, then Recently deleted. A pinned note appears once, in
 * Pinned. Empty notes (not pinned) leave their section for `empty`. Input
 * order (pinned, then newest) is preserved inside each section.
 */
export function groupNotes(
  notes: NoteSummary[],
  projects: Pick<Project, "id" | "name">[],
  isFreeChat: (projectId: string) => boolean,
): NoteGroups {
  const groups: NoteGroups = {
    pinned: [],
    global: [],
    projects: [],
    chats: [],
    deleted: [],
    empty: [],
  };
  const byProject = new Map<string, ProjectNotes>();
  const section = (note: NoteSummary) => {
    const id = note.project_id ?? "";
    let entry = byProject.get(id);
    if (!entry) {
      entry = {
        projectId: id,
        name: projects.find((p) => p.id === id)?.name ?? "Project",
        notes: [],
        threadNotes: [],
      };
      byProject.set(id, entry);
    }
    return entry;
  };
  for (const note of notes) {
    if (note.deleted_at) groups.deleted.push(note);
    else if (!note.pinned && isEmptyNote(note)) groups.empty.push(note);
    else if (note.pinned) groups.pinned.push(note);
    else if (note.scope === "global") groups.global.push(note);
    else if (note.scope === "project") section(note).notes.push(note);
    else if (note.project_id && isFreeChat(note.project_id))
      groups.chats.push(note);
    else section(note).threadNotes.push(note);
  }
  groups.deleted.sort((a, b) =>
    (b.deleted_at ?? "").localeCompare(a.deleted_at ?? ""),
  );
  groups.projects = [...byProject.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  return groups;
}

export type NoteSaveStatus =
  | "idle"
  | "dirty"
  | "saving"
  | "saved"
  | "error"
  | "conflict";

export function saveStatusText(status: NoteSaveStatus, pending = false) {
  switch (status) {
    case "dirty":
    case "saving":
      return "Saving…";
    case "saved":
      return pending ? "Waiting for machine" : "Saved";
    case "error":
      return "Not saved";
    case "conflict":
      return "Not saved";
    default:
      return "";
  }
}

/** Markdown for Copy and Share: the title becomes a heading. */
export function noteMarkdown(title: string, body: string) {
  const heading = title.trim();
  return heading ? `# ${heading}\n\n${body}`.trimEnd() + "\n" : body;
}

/** Deleted notes stay for 30 days; after that the daemon removes them. */
export const RETENTION_DAYS = 30;

/**
 * Whole days a deleted note has left, capped at the retention so a future
 * deleted time (clock skew, a damaged cached record) never promises more.
 * Null when the deleted time cannot be read: the row then shows no count
 * instead of "NaNd left".
 */
export function daysLeft(deletedAt: string, now = Date.now()): number | null {
  const deleted = Date.parse(deletedAt);
  if (!Number.isFinite(deleted) || !Number.isFinite(now)) return null;
  const left = RETENTION_DAYS - Math.floor((now - deleted) / 86_400_000);
  return Math.min(RETENTION_DAYS, Math.max(0, left));
}
