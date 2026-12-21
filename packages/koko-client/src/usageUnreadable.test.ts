import { expect, test } from "bun:test";
import { unreadableTurnsLine } from "./usageUnreadable.ts";

test("zero and absent counts stay silent", () => {
  expect(unreadableTurnsLine(0)).toBeNull();
  expect(unreadableTurnsLine(undefined)).toBeNull();
});

test("singular and plural match the CLI wording", () => {
  expect(unreadableTurnsLine(1)).toBe(
    "1 turn could not be read. Totals may be low. Update Koko to include it.",
  );
  expect(unreadableTurnsLine(3)).toBe(
    "3 turns could not be read. Totals may be low. Update Koko to include them.",
  );
});
