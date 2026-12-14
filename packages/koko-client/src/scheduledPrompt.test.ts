import { expect, test } from "bun:test";
import { isScheduledPrompt, scheduleCaptionLabel, scheduleRow } from "./scheduledPrompt.ts";
import type { ContentPart } from "./types.ts";

const scheduled: ContentPart[] = [
  { type: "system_row", kind: "schedule", text: "From schedule Nightly triage", schedule_id: "s1" },
  { type: "text", text: "Check the build" },
];

test("classification comes from the stored schedule origin, never the text", () => {
  expect(isScheduledPrompt(scheduled)).toBe(true);
  expect(scheduleRow(scheduled)?.schedule_id).toBe("s1");
  // A person typing the same words, and Koko's other rows, stay unfolded.
  expect(isScheduledPrompt([{ type: "text", text: "From schedule Nightly triage" }])).toBe(false);
  expect(
    isScheduledPrompt([
      { type: "system_row", kind: "coordinator_setup", text: "Setup started" },
      { type: "text", text: "hi" },
    ]),
  ).toBe(false);
  expect(isScheduledPrompt([])).toBe(false);
});

test("an older row without a schedule id still classifies, with no link to offer", () => {
  const old: ContentPart[] = [
    { type: "system_row", kind: "schedule", text: "From schedule Old" },
    { type: "text", text: "prompt" },
  ];
  expect(isScheduledPrompt(old)).toBe(true);
  expect(scheduleRow(old)?.schedule_id).toBeUndefined();
});

test("the caption label names the source and the fold state", () => {
  const row = scheduleRow(scheduled)!;
  expect(scheduleCaptionLabel(row, false)).toBe("From schedule Nightly triage. Prompt collapsed");
  expect(scheduleCaptionLabel(row, true)).toBe("From schedule Nightly triage. Prompt expanded");
});
