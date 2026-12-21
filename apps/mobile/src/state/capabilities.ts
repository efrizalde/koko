import {
  chipInsertionEdit,
  COMPOSER_TRIGGER_AFTER,
  COMPOSER_TRIGGER_BEFORE,
  FULLWIDTH_PUNCTUATION,
  isSkillTriggerQuery,
  partToken,
} from "../../../../packages/koko-client/src/composerTokens.ts";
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
/** Match the token at the caret, never email addresses or a selected range. */
export function composerTrigger(
  text: string,
  selection: { start: number; end: number },
): ComposerTrigger | null {
  if (selection.start !== selection.end) return null;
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
) {
  const literal = literalOverride ?? (part.type === "text" ? part.text : partToken(part));
  if (literal === null) return { text, caret: selection.end };
  const trigger = replaceTrigger ? composerTrigger(text, selection) : null;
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
