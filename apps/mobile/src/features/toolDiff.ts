// What an opened tool call draws as a diff (WorkRow): the patch the tool reported, else its edit input.
import { toolOutputDiff } from "../../../../packages/koko-client/src/toolActivity.ts";
import type { JsonValue } from "../state/protocol.ts";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const lines = (text: unknown) => (typeof text === "string" && text ? text.replace(/\n$/, "").split("\n") : []);

/** An edit's input as a diff: replaced strings, a written file, or the patch itself. */
export function editPreview(input: JsonValue): string | null {
  const fields = record(input);
  const pairs: [unknown, unknown][] = [];
  if ("old_string" in fields || "new_string" in fields) pairs.push([fields.old_string, fields.new_string]);
  if (Array.isArray(fields.edits))
    for (const edit of fields.edits) pairs.push([record(edit).old_string, record(edit).new_string]);
  if (pairs.length)
    return pairs
      .map(([before, after]) => [...lines(before).map((l) => `-${l}`), ...lines(after).map((l) => `+${l}`)].join("\n"))
      .join("\n@@\n");
  if (typeof fields.content === "string") return lines(fields.content).map((l) => `+${l}`).join("\n");
  for (const key of ["patch", "diff", "input"])
    if (typeof fields[key] === "string" && /^[-+@]/m.test(fields[key] as string)) return fields[key] as string;
  return null;
}

/**
 * The diff a tool call shows: the unified diff its result carries (`output.diff`, an ACP agent's patch, drawn
 * as the desktop draws it), else an edit or write's input as a diff.
 */
export function toolDiff(kind: string, input: JsonValue, output: JsonValue | null): string | null {
  return toolOutputDiff(output) ?? (kind === "edit" || kind === "write" ? editPreview(input) : null);
}
