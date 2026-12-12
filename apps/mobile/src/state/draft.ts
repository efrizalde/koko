import { useSyncExternalStore } from "react";
import type { PermissionMode, ProviderKind, QuotedFrom } from "./protocol";
import { emptyGroupDraft, type GroupDraft } from "./groups";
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
export function setDraft(patch: Partial<DraftOptions>) {
  draft = { ...draft, ...patch };
  listeners.forEach((fn) => fn());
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

import type { ContentPart } from "./protocol";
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
