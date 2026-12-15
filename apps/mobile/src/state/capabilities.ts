import {
  chipInsertionEdit,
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
/** Match the token at the caret, never email addresses or a selected range. */
export function composerTrigger(
  text: string,
  selection: { start: number; end: number },
): ComposerTrigger | null {
  if (selection.start !== selection.end) return null;
  const match = /(?:^|\s)([$@/#])([^\s$@#]*)$/.exec(
    text.slice(0, selection.start),
  );
  if (!match) return null;
  // Prices are prose: a `$` query must be letter-led, as on the desktop.
  if (match[1] === "$" && !isSkillTriggerQuery(match[2]!)) return null;
  return {
    marker: match[1] as ComposerTrigger["marker"],
    query: match[2]!,
    start: selection.start - match[2]!.length - 1,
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
  const prefix = before && !/\s$/.test(before) ? " " : "";
  const suffix = /\s$/.test(literal) || /^\s/.test(after) ? "" : " ";
  const insertion = prefix + literal + suffix;
  return {
    text: before + insertion + after,
    caret:
      before.length + insertion.length + (!suffix && /^ /.test(after) ? 1 : 0),
  };
}
