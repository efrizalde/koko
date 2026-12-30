// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Koko Pals on the phone (#248): what a Pal row says, how the list sorts, which threads belong to Pals, the create and
// edit drafts, memory groups, and the memory receipts under a Pal's replies. Pure, so the rules are tested alone; the
// store is `pals.ts`.
import { attentionKind, type AttentionSignals } from "../../../../packages/koko-client/src/threadAttention.ts";
import { fields, findToolJson, nativeName } from "../../../../packages/koko-client/src/nativeToolResult.ts";
import type { Block } from "../../../../packages/koko-client/src/transcript.ts";
import {
  MEMORY_BODY_HARD_BYTES,
  MEMORY_TITLE_MAX_CHARS,
  PAL_DESCRIPTION_MAX_CHARS,
  PAL_NAME_MAX_CHARS,
  PAL_SOUL_MAX_CHARS,
  PAL_USER_CONTEXT_MAX_CHARS,
  type MemoryScope,
  type MemoryType,
  type ProjectMemoryDetails,
  type ProjectMemoryKind,
  type Pal,
  type PalAvatar,
  type PalModel,
  type PalPreset,
  type PalsUpdateParams,
  type Thread,
} from "../../../../packages/koko-client/src/types.ts";

/** JSON-RPC "method not found": a daemon from before Pals. */
export const METHOD_NOT_FOUND = -32601;
/** The daemon's CONFLICT code (a stale `expected_version` or `expected_updated_at`). */
export const CONFLICT = -32004;

/** A refusal because someone else changed it first. */
export function isConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ((error as { code?: unknown }).code === CONFLICT) return true;
  const problem = (error as { data?: { problem?: { kind?: unknown } } }).data?.problem;
  return problem?.kind === "conflict";
}

// ---- the list ----

const activityAt = (pal: Pal) => pal.last_activity_at ?? pal.updated_at ?? "";

/** Pinned first, then the most recent activity, then by name. Hidden Pals only when asked for. */
export function sortPals(pals: readonly Pal[], showHidden = false): Pal[] {
  return pals
    .filter((pal) => pal.status !== "deleting" && (showHidden || !pal.hidden))
    .sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        activityAt(b).localeCompare(activityAt(a)) ||
        a.profile.name.localeCompare(b.profile.name),
    );
}

/** Every thread that belongs to a Pal: kept out of the ordinary thread lists and shown under the Pal instead. */
export function palThreadIds(pals: readonly Pal[]): Set<string> {
  const ids = new Set<string>();
  for (const pal of pals) {
    for (const id of pal.thread_ids ?? []) ids.add(id);
    if (pal.canonical_thread_id) ids.add(pal.canonical_thread_id);
  }
  return ids;
}

/** The Pal a thread belongs to, if any. */
export function palForThread(pals: readonly Pal[], threadId: string | null | undefined): Pal | undefined {
  if (!threadId) return undefined;
  return pals.find((pal) => pal.canonical_thread_id === threadId || (pal.thread_ids ?? []).includes(threadId));
}

/** The composer of a Pal chat speaks to the Pal; `queues` is a busy Pal on a computer that cannot join the turn. */
export function palPlaceholder(name: string, queues: boolean): string {
  return queues ? "Ask for follow-up changes…" : `Message ${name.trim() || "your Pal"}…`;
}

/** One mark per row: waiting for you beats an error, which beats an unread reply, which beats paused. */
export type PalMark = "waiting" | "error" | "unread" | "paused" | null;

export function palMark(pal: Pal, threads: ReadonlyMap<string, Thread>, signals: AttentionSignals): PalMark {
  const ids = new Set(pal.thread_ids ?? []);
  if (pal.canonical_thread_id) ids.add(pal.canonical_thread_id);
  const kinds = [...ids].flatMap((id) => {
    const thread = threads.get(id);
    return thread ? [attentionKind(thread, signals)] : [];
  });
  if (kinds.includes("blocked")) return "waiting";
  if (pal.status === "error" || pal.attention) return "error";
  if ((pal.status === "active" && pal.heartbeat?.message) || kinds.includes("done")) return "unread";
  if (pal.status === "paused") return "paused";
  return null;
}

/** The second line of a Pal row: what the mark means, else the start of its self-introduction. */
export function palSubtitle(pal: Pal, mark: PalMark): string {
  const intro = pal.profile.description.split("\n").find((line) => line.trim())?.trim() ?? "";
  const word =
    mark === "waiting"
      ? "Waiting for you"
      : mark === "error"
        ? pal.attention?.message || "Couldn't start"
        : mark === "unread"
          ? "New reply"
          : mark === "paused"
            ? "Paused"
            : "";
  const hidden = pal.hidden ? "Hidden" : "";
  return [hidden, word, word ? "" : intro].filter(Boolean).join(" · ");
}

// ---- avatars ----

export type AvatarView =
  | { kind: "emoji"; emoji: string; background: string }
  | { kind: "image"; revision: number; background: string }
  | { kind: "initial"; letter: string; background: string };

/** A stable hue for a Pal without one, from its id. */
export function fallbackHue(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return hash % 360;
}

export function hueColor(hue: number, alpha = 1): string {
  const h = Math.round(((hue % 360) + 360) % 360);
  return alpha === 1 ? `hsl(${h}, 52%, 46%)` : `hsla(${h}, 52%, 46%, ${alpha})`;
}

/** What a Pal's avatar draws: its emoji, its uploaded image, else its initial on its hue. A preset portrait has no art on the phone. */
export function avatarView(pal: Pick<Pal, "id"> & { profile: Pick<Pal["profile"], "name" | "hue"> & { avatar?: PalAvatar | null } }): AvatarView {
  const hue = pal.profile.hue ?? fallbackHue(pal.id);
  const background = hueColor(hue);
  const avatar = pal.profile.avatar;
  // An emoji sits on a soft tint of the hue, so the glyph's own colours carry it.
  if (avatar?.kind === "emoji" && avatar.emoji.trim()) return { kind: "emoji", emoji: avatar.emoji.trim(), background: hueColor(hue, 0.18) };
  if (avatar?.kind === "image") return { kind: "image", revision: avatar.revision, background };
  const letter = Array.from(pal.profile.name.trim())[0]?.toUpperCase() ?? "?";
  return { kind: "initial", letter, background };
}

// ---- create ----

export interface PalDraft {
  name: string;
  description: string;
  /** One emoji, or empty for the initial. */
  emoji: string;
  soul: string;
  /** From a preset; the person has no hue control. */
  hue: number | null;
  /** Only the person fills this: no preset and no default. */
  model: PalModel;
}
export type PalDraftField = "name" | "description" | "emoji" | "soul";

export const EMPTY_PAL_DRAFT: PalDraft = { name: "", description: "", emoji: "", soul: "", hue: null, model: {} };

/** A preset fills only the fields the person has not touched. */
export function applyPreset(draft: PalDraft, touched: ReadonlySet<PalDraftField>, preset: PalPreset): PalDraft {
  const next = { ...draft };
  if (!touched.has("name")) next.name = preset.name;
  if (!touched.has("description")) next.description = preset.description;
  if (!touched.has("soul")) next.soul = preset.soul;
  if (!touched.has("emoji")) {
    next.emoji = preset.avatar.kind === "emoji" ? preset.avatar.emoji : "";
    next.hue = preset.hue ?? null;
  }
  return next;
}

const over = (text: string, max: number) => Array.from(text).length - max;

/** Why Create can't run yet, naming what is missing or too long; null when it can. */
export function createProblem(draft: PalDraft): string | null {
  if (!draft.name.trim()) return "Add a name to create this Pal.";
  return limitProblem({ name: draft.name, description: draft.description, soul: draft.soul })
    ?? (modelChosen(draft.model) ? null : "Choose a model to create this Pal.");
}

/** A Pal runs only with both an agent and a model picked; the computer enforces the same. */
export function modelChosen(model: PalModel | null | undefined): boolean {
  return !!model?.provider && !!model.model?.trim();
}

function limitProblem(values: { name?: string; description?: string; soul?: string; user_context?: string }): string | null {
  const checks: [string | undefined, number, string][] = [
    [values.name?.trim(), PAL_NAME_MAX_CHARS, "name"],
    [values.description, PAL_DESCRIPTION_MAX_CHARS, "introduction"],
    [values.soul, PAL_SOUL_MAX_CHARS, "personality"],
    [values.user_context, PAL_USER_CONTEXT_MAX_CHARS, "text"],
  ];
  for (const [text, max, what] of checks) {
    if (text === undefined) continue;
    const extra = over(text, max);
    if (extra > 0) return `The ${what} is ${extra} ${extra === 1 ? "character" : "characters"} too long.`;
  }
  return null;
}

/** "120 / 12000": the live count under a long text field. */
export function charCount(text: string, max: number): string {
  return `${Array.from(text).length} / ${max}`;
}

export function createParams(draft: PalDraft) {
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...(draft.emoji.trim() ? { avatar: { kind: "emoji" as const, emoji: draft.emoji.trim() } } : {}),
    ...(draft.hue != null ? { hue: draft.hue } : {}),
    soul: draft.soul,
    capabilities: { memory: true, tasks: true, automations: true, own_skills: true, browser: true, model: draft.model },
  };
}

// ---- edit ----

/** The panel pages that edit text with an explicit Save. */
export type PalEditPage = "profile" | "soul" | "user_context";

export interface PalEditDraft {
  name: string;
  description: string;
  emoji: string;
  soul: string;
  user_context: string;
}

export function editDraftOf(pal: Pal): PalEditDraft {
  const avatar = pal.profile.avatar;
  return {
    name: pal.profile.name,
    description: pal.profile.description,
    emoji: avatar?.kind === "emoji" ? avatar.emoji : "",
    soul: pal.profile.soul,
    user_context: pal.profile.user_context,
  };
}

type EditChanges = Omit<PalsUpdateParams, "pal_id" | "expected_version">;

/** Only what this page changed against `base`, so a save never rewrites a field it did not show. */
export function editChanges(page: PalEditPage, base: Pal, draft: PalEditDraft): EditChanges {
  const was = editDraftOf(base);
  const changes: EditChanges = {};
  if (page === "profile") {
    if (draft.name.trim() !== was.name) changes.name = draft.name.trim();
    if (draft.description.trim() !== was.description.trim()) changes.description = draft.description.trim();
    const emoji = draft.emoji.trim();
    if (emoji && emoji !== was.emoji) changes.avatar = { kind: "emoji", emoji };
  } else if (page === "soul") {
    if (draft.soul !== was.soul) changes.soul = draft.soul;
  } else if (draft.user_context !== was.user_context) changes.user_context = draft.user_context;
  return changes;
}

export function editDirty(page: PalEditPage, base: Pal, draft: PalEditDraft): boolean {
  return Object.keys(editChanges(page, base, draft)).length > 0;
}

/** Why Save can't run: a missing name or a text over its limit. */
export function editProblem(page: PalEditPage, draft: PalEditDraft): string | null {
  if (page === "profile") {
    if (!draft.name.trim()) return "Add a name to save.";
    return limitProblem({ name: draft.name, description: draft.description });
  }
  return page === "soul" ? limitProblem({ soul: draft.soul }) : limitProblem({ user_context: draft.user_context });
}

// ---- memory ----

/** Groups in the order the Saved Memories surface shows them. */
export const MEMORY_GROUPS: readonly { type: MemoryType; title: string }[] = [
  { type: "user", title: "About you" },
  { type: "feedback", title: "Your preferences" },
  { type: "project", title: "Projects" },
  { type: "reference", title: "References" },
];

/** A project's memory is grouped by what it holds instead. */
export const PROJECT_MEMORY_GROUPS: readonly { type: ProjectMemoryKind; title: string }[] = [
  { type: "preference", title: "Preferences" },
  { type: "decision", title: "Decisions" },
  { type: "fix", title: "Fixes" },
  { type: "goal", title: "Finished work" },
];

type Grouped = { type: MemoryType; updated_at: string; project?: ProjectMemoryDetails };

export function groupMemories<T extends Grouped>(entries: readonly T[]): { type: MemoryType | ProjectMemoryKind; title: string; entries: T[] }[] {
  const groups: readonly { type: MemoryType | ProjectMemoryKind; title: string }[] = entries.some((entry) => entry.project) ? PROJECT_MEMORY_GROUPS : MEMORY_GROUPS;
  return groups
    .map((group) => ({
      ...group,
      entries: entries.filter((entry) => (entry.project?.kind ?? entry.type) === group.type).sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    }))
    .filter((group) => group.entries.length > 0);
}

/** A search snippet without the daemon's `**` match marks. */
export function plainSnippet(snippet: string): string {
  return snippet.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

export type MemoryScopeKey = "pal" | "user" | "project";

/** `id` is the Pal or the project; About you has none. */
export function memoryScope(key: MemoryScopeKey, id: string): MemoryScope {
  if (key === "project") return { kind: "project", project_id: id };
  return key === "user" ? { kind: "user" } : { kind: "pal", pal_id: id };
}

export function scopeKey(scope: MemoryScope): MemoryScopeKey {
  return scope.kind;
}

/** Who wrote a project's entry, and what it replaced. */
export function projectMemorySource(details: ProjectMemoryDetails): string {
  const by = details.automatic ? "Koko saved this from a chat." : "Saved by an agent or edited by you.";
  if (!details.replaces) return by;
  return `${by} It replaced ${details.replaces === 1 ? "an older version" : `${details.replaces} older versions`}.`;
}

/** A `memory.changed` notification touches what a screen shows. */
export function memoryChangeHits(change: { scope?: MemoryScope | null; name?: string | null }, scope: MemoryScope, name?: string): boolean {
  if (!change.scope || change.scope.kind !== scope.kind) return false;
  if (change.scope.kind === "pal" && scope.kind === "pal" && change.scope.pal_id !== scope.pal_id) return false;
  if (change.scope.kind === "project" && scope.kind === "project" && change.scope.project_id !== scope.project_id) return false;
  return !name || !change.name || change.name === name;
}

/** UTF-8 size of a memory body, for its byte budget. */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Why a memory edit can't be saved: an empty title or body, or one over its limit. A project's rule can be its title alone. */
export function memoryEditProblem(edit: { title: string; body: string }, bodyOptional = false): string | null {
  if (!edit.title.trim()) return "Add a title to save.";
  if (!bodyOptional && !edit.body.trim()) return "Add some text to save.";
  const extra = over(edit.title.trim(), MEMORY_TITLE_MAX_CHARS);
  if (extra > 0) return `The title is ${extra} ${extra === 1 ? "character" : "characters"} too long.`;
  if (utf8Bytes(edit.body) > MEMORY_BODY_HARD_BYTES) return "This memory is too long. Shorten it or split it in two.";
  return null;
}

export function memoryTypeTitle(entry: { type: MemoryType; project?: ProjectMemoryDetails }): string {
  const groups: readonly { type: string; title: string }[] = entry.project ? PROJECT_MEMORY_GROUPS : MEMORY_GROUPS;
  const type = entry.project?.kind ?? entry.type;
  return groups.find((group) => group.type === type)?.title ?? type;
}

// ---- receipts ----

export interface MemoryRef {
  scope: MemoryScopeKey;
  name: string;
  title: string;
}
export interface MemoryReceipts {
  remembered: MemoryRef[];
  reads: MemoryRef[];
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * "Remembered" and "Read N memories" under a reply, from the turn's `koko_memory` calls (#248 §2): a write or a
 * consolidate that answered with its entry is a save, a read that answered with its entry is a read. Failed and
 * unfinished calls say nothing; an entry counts once per list.
 */
export function memoryReceipts(blocks: readonly Block[]): MemoryReceipts {
  const remembered = new Map<string, MemoryRef>();
  const reads = new Map<string, MemoryRef>();
  for (const block of blocks) {
    if (block.kind !== "tool" || !block.complete || block.isError || nativeName(block.call.name) !== "memory") continue;
    const input = fields(block.call.input);
    const action = text(input.action);
    if (action !== "write" && action !== "consolidate" && action !== "read") continue;
    const entry = findToolJson(block.output, (value) => {
      const name = text(value.name);
      const title = text(value.title);
      if (!name || !title || value.error) return null;
      const scope = text(value.scope) || text(input.scope);
      return { scope: scope === "user" ? ("user" as const) : ("pal" as const), name, title };
    });
    if (!entry) continue;
    const key = `${entry.scope}:${entry.name}`;
    if (action === "read") {
      if (!reads.has(key)) reads.set(key, entry);
    } else {
      remembered.delete(key);
      remembered.set(key, entry);
    }
  }
  return { remembered: [...remembered.values()], reads: [...reads.values()] };
}

export function hasReceipts(receipts: MemoryReceipts): boolean {
  return receipts.remembered.length > 0 || receipts.reads.length > 0;
}

/** "Read 3 memories". */
export function readsLabel(count: number): string {
  return `Read ${count} ${count === 1 ? "memory" : "memories"}`;
}
