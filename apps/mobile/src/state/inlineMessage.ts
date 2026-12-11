import {
  createComposerMentionReference,
  createComposerPullReference,
  partToken,
  pullReferenceIdentity,
  type ComposerMentionReference,
  type ComposerPullReference,
} from "../../../../packages/koko-client/src/composerTokens.ts";
import {
  formatThreadReference,
  type ComposerThreadReference,
} from "../../../../packages/koko-client/src/threadReferences.ts";
import { parseKokoMention } from "../../../../packages/koko-client/src/userInput.ts";
import type { ContentPart, SkillInfo } from "./protocol";

export function isInlinePart(part: ContentPart) {
  return (
    part.type === "text" ||
    (part.type !== "thread_reference" && partToken(part) !== null)
  );
}

/** Text and mentions share a native text paragraph; files keep their own tiles. */
export function groupInlineParts(
  entries: { part: ContentPart; index: number }[],
) {
  const groups: { inline: boolean; entries: typeof entries }[] = [];
  for (const entry of entries) {
    const inline = isInlinePart(entry.part);
    const last = groups.at(-1);
    if (inline && last?.inline) last.entries.push(entry);
    else groups.push({ inline, entries: [entry] });
  }
  return groups;
}

export function inlineTextRuns(parts: readonly ContentPart[]) {
  const runs: { text: string; highlighted: boolean }[] = [];
  for (const part of parts) {
    const token = partToken(part);
    const text = part.type === "text" ? part.text : token;
    if (!text) continue;
    const previous = runs.at(-1);
    // Older clients appended context parts without surrounding text spaces.
    if (
      previous &&
      (previous.highlighted || token !== null) &&
      !/\s$/.test(previous.text) &&
      !/^[\s,.;:!?)}\]]/.test(text) &&
      !/[({\[]$/.test(previous.text)
    )
      runs.push({ text: " ", highlighted: false });
    runs.push({ text, highlighted: token !== null });
  }
  return runs;
}

/** The token a picked part inserts, disambiguated against the parts already selected. */
export function pickedToken(part: ContentPart, selected: readonly ContentPart[]): string | null {
  const sources = inlineTokenSources(selected);
  if (part.type === "thread_reference") return threadToken(part, sources.threads);
  if (part.type === "pull_request_reference")
    return createComposerPullReference(part, sources.pulls).token;
  if (part.type === "mention" && parseKokoMention(part.path))
    return createComposerMentionReference(part, sources.mentionRefs, sources.threads.map((r) => r.token)).token;
  return partToken(part);
}

function threadToken(
  part: Extract<ContentPart, { type: "thread_reference" }>,
  existing: readonly ComposerThreadReference[],
): string {
  const previous = existing.find((r) => r.part.thread_id === part.thread_id);
  if (previous) return previous.token;
  const used = new Set(existing.map((r) => r.token));
  let token = formatThreadReference(part);
  let index = 2;
  while (used.has(token)) token = formatThreadReference({ title: `${part.title} (${index++})` });
  return token;
}

/** Whether two picked parts name the same reference (one registration each). */
export function sameReference(a: ContentPart, b: ContentPart): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "thread_reference" && b.type === "thread_reference") return a.thread_id === b.thread_id;
  if (a.type === "pull_request_reference" && b.type === "pull_request_reference")
    return pullReferenceIdentity(a) === pullReferenceIdentity(b);
  if (a.type === "mention" && b.type === "mention") return a.path === b.path;
  if (a.type === "file_mention" && b.type === "file_mention") return a.path === b.path;
  if (a.type === "skill" && b.type === "skill") return a.path === b.path;
  return false;
}

/** Keep selected native identities available after the suggestion sheet closes. */
export function inlineTokenSources(parts: readonly ContentPart[]) {
  const mentions = new Set<string>();
  const skills: SkillInfo[] = [];
  const threads: ComposerThreadReference[] = [];
  const mentionRefs: ComposerMentionReference[] = [];
  const pulls: ComposerPullReference[] = [];
  for (const part of parts) {
    if (part.type === "file_mention") mentions.add(part.path);
    else if (part.type === "thread_reference") {
      if (!threads.some((r) => r.part.thread_id === part.thread_id))
        threads.push({ token: threadToken(part, threads), part });
    } else if (part.type === "pull_request_reference") {
      if (!pulls.some((r) => pullReferenceIdentity(r.part) === pullReferenceIdentity(part)))
        pulls.push(createComposerPullReference(part, pulls));
    } else if (part.type === "mention" && parseKokoMention(part.path)) {
      if (!mentionRefs.some((r) => r.part.path === part.path))
        mentionRefs.push(createComposerMentionReference(part, mentionRefs, threads.map((r) => r.token)));
    } else if (part.type === "skill" || part.type === "mention")
      skills.push({
        name: part.name,
        path: part.path,
        enabled: true,
        scope: part.type === "mention" ? "plugin" : "other",
        ...(part.type === "mention" ? { display_name: part.display_name } : {}),
      });
  }
  return { mentions, skills, threads, mentionRefs, pulls };
}
