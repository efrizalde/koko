import {
  chipInsertionEdit,
  COMPOSER_TRIGGER_AFTER,
  COMPOSER_TRIGGER_BEFORE,
  FULLWIDTH_PUNCTUATION,
  isSkillTriggerQuery,
  partToken,
} from "../../../../packages/koko-client/src/composerTokens.ts";
import { foldSearchText } from "../../../../packages/koko-client/src/searchText.ts";
import type { ContentPart, SkillInfo } from "./protocol";
/** Preserve the provider's native skill/plugin distinction on the wire. */
export function capabilityPart(skill: SkillInfo): ContentPart {
  if (skill.scope === "plugin")
    return {
      type: "mention",
      name: skill.name,
      path: skill.path,
      ...(skill.display_name ? { display_name: skill.display_name } : {}),
    };
  return { type: "skill", name: skill.name, path: skill.path };
}
export function commandText(name: string) {
  return `/${name.replace(/^\/+/, "")} `;
}

/** Lower is better; null is no match. Exact, prefix, word start, substring, then in-order letters, as on the desktop. */
function skillNameScore(value: string, needle: string): number | null {
  const haystack = foldSearchText(value);
  if (haystack === needle) return 0;
  if (haystack.startsWith(needle)) return 1;
  const boundary = haystack.search(
    new RegExp(`(?:^|[\\s:_-])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  if (boundary >= 0) return 2 + boundary / 100;
  const included = haystack.indexOf(needle);
  if (included >= 0) return 4 + included / 100;
  let at = 0;
  for (const character of needle) {
    at = haystack.indexOf(character, at);
    if (at < 0) return null;
    at += 1;
  }
  return 10 + (haystack.length - needle.length) / 100;
}

/**
 * Skills matching `query`, best first. Names and display names match by
 * in-order letters, so an abbreviation finds its skill; a description only
 * matches as plain text, a step lower, so letters strewn through a long
 * description never rank a row. An empty query keeps the catalog order.
 */
export function rankSkillMatches<T extends Pick<SkillInfo, "name" | "display_name" | "description">>(
  skills: readonly T[],
  query: string,
): T[] {
  const needle = foldSearchText(query.trim());
  if (!needle) return [...skills];
  const scored: { skill: T; score: number }[] = [];
  for (const skill of skills) {
    const scores = [
      skillNameScore(skill.name, needle),
      skill.display_name ? skillNameScore(skill.display_name, needle) : null,
      // A description match ranks a step below the same match on a name,
      // and scattered letters in a description do not count.
      skill.description
        ? (() => {
            const score = skillNameScore(skill.description, needle);
            return score != null && score < 10 ? score + 1 : null;
          })()
        : null,
    ].filter((score): score is number => score != null);
    if (scores.length) scored.push({ skill, score: Math.min(...scores) });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.skill.name.localeCompare(b.skill.name))
    .map(({ skill }) => skill);
}

/**
 * The browse list search for skills, plugins, and commands. It ranks the
 * same way composer suggestions do, so accents fold and an abbreviation
 * finds its row; a typed trigger marker (`$`, `@`, `/`) is syntax, not
 * text to find.
 */
export function searchCapabilities<T extends Pick<SkillInfo, "name" | "display_name" | "description">>(
  items: readonly T[],
  query: string,
): T[] {
  return rankSkillMatches(items, query.trim().replace(/^[$@/]/, ""));
}

export interface ComposerTrigger {
  marker: "$" | "@" | "/" | "#";
  query: string;
  start: number;
  end: number;
}
// Groups: 1 whitespace prefix, 2 punctuation or bracket prefix, 3 marker, 4 query.
// Full-width punctuation inside the query closes the picker: the sentence moved on.
const COMPOSER_TRIGGER = new RegExp(
  String.raw`(?:^|(\s)|([${COMPOSER_TRIGGER_BEFORE}]))([$@/#])([^\s$@#${FULLWIDTH_PUNCTUATION}]*)$`,
);
/** Text ending here needs no space before an inserted chip. */
const NO_PREFIX_SPACE = new RegExp(`[\\s${COMPOSER_TRIGGER_BEFORE}]$`);
/** Text starting here needs no space after an inserted chip. */
const NO_SUFFIX_SPACE = new RegExp(`^[\\s${COMPOSER_TRIGGER_AFTER}]`);
/** Closing punctuation or a closing bracket right after the insertion point. */
const CLOSING_AFTER = new RegExp(`^[${COMPOSER_TRIGGER_AFTER}]`);
/** Words joined by single spaces, with one trailing space while the next word is typed. */
const SPACED_MENTION_QUERY = new RegExp(
  String.raw`^[^\s$@#${FULLWIDTH_PUNCTUATION}]+(?: [^\s$@#${FULLWIDTH_PUNCTUATION}]+)* ?$`,
);
export interface MentionContinuation {
  /** Index of the `@` that opened the picker. */
  start: number;
  /** End offset of the active mention query in `text`. */
  end: number;
  /** Snapshot of `text` when `start` and `end` were recorded. */
  text: string;
}

const MENTION_TOKEN_AFTER = new RegExp(
  String.raw`^[\s,.;:!?${COMPOSER_TRIGGER_AFTER}"'”’]`,
);

/**
 * Carry an open `@` picker's continuation forward across a single edit inside
 * its query or caret movement within `[start + 1, end]`. Clamping `caret` to
 * `text.length` keeps React Native's lagged selection change from dropping an
 * active continuation during `onChangeText`.
 */
export function advanceMentionContinuation(
  prev: MentionContinuation | null,
  text: string,
  caret: number,
): MentionContinuation | null {
  if (!prev) return null;
  const at = Math.max(0, Math.min(caret, text.length));
  if (text === prev.text) return at > prev.start && at <= prev.end ? prev : null;
  const minLen = Math.min(prev.text.length, text.length);
  let editStart = 0;
  while (editStart < minLen && prev.text[editStart] === text[editStart]) editStart++;
  let suffix = 0;
  const maxSuffix = minLen - editStart;
  while (suffix < maxSuffix && prev.text[prev.text.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++;
  const oldEnd = prev.text.length - suffix;
  if (editStart <= prev.start || oldEnd > prev.end) return null;
  const end = prev.end + (text.length - prev.text.length);
  if (at <= prev.start || at > end) return null;
  return { start: prev.start, end, text };
}

/** True when an already-selected `@` token covers `[start, end]` at or before `caret` and ends at a boundary. */
export function isCompletedMentionAt(
  text: string,
  caret: number,
  start: number,
  tokens: readonly string[],
): boolean {
  for (const token of tokens) {
    if (!token.startsWith("@") || !text.startsWith(token, start)) continue;
    const end = start + token.length;
    if (end <= caret && (end === text.length || MENTION_TOKEN_AFTER.test(text.slice(end)))) {
      return true;
    }
  }
  return false;
}

/**
 * Match the token at the caret, never email addresses or a selected range.
 * Spaces stay in an `@` query only when `continuationStart` names that same
 * `@`: the picker was already open there and a multi-word name is still
 * being typed. Without it, an old `@` in prose never reopens.
 */
export function composerTrigger(
  text: string,
  selection: { start: number; end: number },
  continuationStart?: number | null,
): ComposerTrigger | null {
  if (selection.start !== selection.end) return null;
  if (
    continuationStart != null &&
    text[continuationStart] === "@" &&
    (continuationStart === 0 ||
      new RegExp(`[\\s${COMPOSER_TRIGGER_BEFORE}]`).test(
        text[continuationStart - 1]!,
      ))
  ) {
    const query = text.slice(continuationStart + 1, selection.start);
    if (SPACED_MENTION_QUERY.test(query))
      return {
        marker: "@",
        query,
        start: continuationStart,
        end: selection.start,
      };
  }
  const match = COMPOSER_TRIGGER.exec(text.slice(0, selection.start));
  if (!match) return null;
  // Full-width punctuation and opening brackets open the skill, mention and
  // pull request pickers, as on the desktop. The slash marker still needs
  // whitespace or the start, so a path typed mid-sentence stays prose.
  if (match[2] && match[3] === "/") return null;
  // Prices are prose: a `$` query must be letter-led, as on the desktop.
  if (match[3] === "$" && !isSkillTriggerQuery(match[4]!)) return null;
  return {
    marker: match[3] as ComposerTrigger["marker"],
    query: match[4]!,
    start: selection.start - match[4]!.length - 1,
    end: selection.start,
  };
}
export function replaceComposerTrigger(
  text: string,
  trigger: ComposerTrigger,
  insertion = "",
) {
  const next =
    text.slice(0, trigger.start) + insertion + text.slice(trigger.end);
  return { text: next, caret: trigger.start + insertion.length };
}

/** Picker choices occupy editable text at the caret, retaining the suffix. */
export function insertComposerPart(
  text: string,
  selection: { start: number; end: number },
  part: ContentPart,
  replaceTrigger = true,
  literalOverride?: string,
  continuationStart?: number | null,
) {
  const literal = literalOverride ?? (part.type === "text" ? part.text : partToken(part));
  if (literal === null) return { text, caret: selection.end };
  const trigger = replaceTrigger ? composerTrigger(text, selection, continuationStart) : null;
  const start = Math.min(trigger?.start ?? selection.start, text.length);
  const end = Math.min(trigger?.end ?? selection.end, text.length);
  // A pick made with the caret inside (or directly after) a fenced code block
  // lands outside the block, on a new line after the closing fence.
  const fenced = chipInsertionEdit(text, start, end, literal.endsWith(" ") ? literal : `${literal} `);
  if (fenced)
    return {
      text: text.slice(0, fenced.start) + fenced.replacement + text.slice(fenced.end),
      caret: fenced.start + fenced.replacement.length,
    };
  const before = text.slice(0, start);
  const after = text.slice(end);
  // A chip hugs the punctuation around it: no space after full-width
  // punctuation or an opening bracket, and none before closing punctuation.
  const prefix = before && !NO_PREFIX_SPACE.test(before) ? " " : "";
  const trimmed =
    CLOSING_AFTER.test(after) && literal.endsWith(" ")
      ? literal.slice(0, -1)
      : literal;
  const suffix = /\s$/.test(trimmed) || NO_SUFFIX_SPACE.test(after) ? "" : " ";
  const insertion = prefix + trimmed + suffix;
  return {
    text: before + insertion + after,
    caret:
      before.length + insertion.length + (!suffix && /^ /.test(after) ? 1 : 0),
  };
}
