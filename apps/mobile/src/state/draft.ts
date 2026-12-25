import { useSyncExternalStore } from "react";
import { FREE_CHAT_PROJECT_ID, type ContentPart, type PermissionMode, type ProviderKind, type QuotedFrom } from "./protocol";
import { emptyGroupDraft, type GroupDraft } from "./groups";
import { DraftChoiceTracker } from "./draftDefaultsModel";
/** Group choices (`GroupDraft`) apply only to the project they were made for. */
export interface DraftOptions extends GroupDraft {
  projectId: string;
  provider: ProviderKind;
  instance: string;
  model: string;
  effort: string;
  permission: PermissionMode;
  worktree: boolean;
  baseBranch: string;
  /** The message this new chat was started from (#290), recorded on the thread at create. One chat only. */
  quotedFrom?: QuotedFrom | null;
}
let draft: DraftOptions = {
  projectId: "",
  provider: "claude-code",
  instance: "default",
  model: "",
  effort: "",
  permission: "supervised",
  worktree: true,
  baseBranch: "",
  ...emptyGroupDraft,
};
const listeners = new Set<() => void>();
// Fields chosen for this unsent draft, so defaults arriving late on a
// connection fill only the rest (`draftDefaultsModel.ts`).
const choices = new DraftChoiceTracker<DraftOptions>();
/**
 * Patch the draft. A patch is a choice for this draft unless `choice` is
 * false, which is for reconciliation the app does on its own (an unavailable
 * agent giving way to an available one): that must not block the saved
 * defaults still on their way.
 */
export function setDraft(patch: Partial<DraftOptions>, opts?: { choice?: boolean }) {
  if (opts?.choice !== false) choices.mark(patch);
  draft = { ...draft, ...patch };
  listeners.forEach((fn) => fn());
}
/** Apply the computer's saved defaults to the fields nobody chose yet. */
export function applyDraftDefaults(defaults: Partial<DraftOptions>) {
  const next = choices.applyDefaults(draft, defaults);
  if (next === draft) return;
  draft = next;
  listeners.forEach((fn) => fn());
}
/** The draft was sent: the next fresh draft receives defaults whole again. */
export function resetDraftChoices() {
  choices.reset();
}
/** General entry points start fresh without losing model choices or unsent text. */
export function beginFreeChat() {
  setDraft({ projectId: FREE_CHAT_PROJECT_ID, baseBranch: "", worktree: false, ...emptyGroupDraft });
}

export function getDraft() {
  return draft;
}
export function useDraft() {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getDraft,
    getDraft,
  );
}

const context = new Map<string, ContentPart[]>();
const noParts: ContentPart[] = [];
export function addContext(key: string, part: ContentPart) {
  context.set(key, [...(context.get(key) ?? []), part]);
  listeners.forEach((fn) => fn());
}
export function clearContext(key: string) {
  context.delete(key);
  listeners.forEach((fn) => fn());
}
export function useContextParts(key: string) {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => context.get(key) ?? noParts,
    () => noParts,
  );
}

// Text seeded into a composer from outside it (Quote / New chat from a
// long-pressed message, #290): keyed by thread id, or "new" for the
// new-chat composer. The composer prepends it to whatever is drafted and
// clears the seed; nothing sends on its own.
const seeds = new Map<string, string>();
export function seedComposerText(key: string, text: string) {
  seeds.set(key, text);
  listeners.forEach((fn) => fn());
}
/** A seed the composer has not taken yet, so a second handoff can append instead of replacing it. */
export function composerSeed(key: string): string | null {
  return seeds.get(key) ?? null;
}
export function clearComposerSeed(key: string) {
  if (!seeds.delete(key)) return;
  listeners.forEach((fn) => fn());
}
export function useComposerSeed(key: string): string | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => seeds.get(key) ?? null,
    () => null,
  );
}
