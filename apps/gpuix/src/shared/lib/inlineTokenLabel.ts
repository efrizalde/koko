// Display text for inline tokens, shared by sent messages and the composer.

import { parseComposerChip, parseKokoMention } from "./userInput.ts"

export type InlineTokenKind = "skill" | "plugin" | "computer" | "browser" | "thread" | "note" | "task" | "project" | "folder" | "model" | "pal" | "pull" | "file" | "attachment" | "secret" | "anchor"

/** The chip kind for a `mention` part's path: `@Computer`, `@Browser`, a Koko Pal, note, task, project, folder or model, or a plugin. */
export function mentionTokenKind(path: string): "computer" | "browser" | "pal" | "note" | "task" | "project" | "folder" | "model" | "plugin" | "secret" | "anchor" {
  return parseKokoMention(path)?.kind ?? parseComposerChip(path)?.kind ?? "plugin"
}

/** `@"Title · Project"` → `Title · Project`; `@notes.md` → `notes.md`; `$animate` → `animate`; `#123` stays `#123`. */
export function inlineTokenLabel(kind: InlineTokenKind, text: string): string {
  if (kind === "pull") return text
  const body = text.slice(1)
  if ((kind === "thread" || kind === "pal" || kind === "note" || kind === "task" || kind === "project" || kind === "folder" || kind === "model" || kind === "anchor") && body.startsWith('"')) {
    try {
      return JSON.parse(body) as string
    } catch {
      return body.replace(/^"|"$/g, "")
    }
  }
  return body
}
