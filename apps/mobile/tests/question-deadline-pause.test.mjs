import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const approvals = readFileSync(
  new URL("../src/features/Approvals.tsx", import.meta.url),
  "utf8",
);

test("a failed deadline pause does not block the next touch from retrying", () => {
  // The pause flag is set before the request lands. If the request fails
  // and the flag stays set, every later touch skips the pause while the
  // countdown keeps running against the reader.
  assert.match(
    approvals,
    /actOnRequest\(approvalId, action\)\.catch\(\(\) => \{\s*paused\.current = action === "resume";/,
  );
  assert.doesNotMatch(
    approvals,
    /actOnRequest\(approvalId, action\)\.catch\(\(\) => \{\}\)/,
  );
});

test("a failed resume retries instead of holding the deadline", () => {
  assert.match(
    approvals,
    /action === "resume" && mounted\.current[\s\S]*?setTimeout\(\(\) => latest\.current\(\), 5000\)/,
  );
  // Leaving the card still sends one resume, with no retry loop after it.
  assert.match(approvals, /mounted\.current = false;\s*latest\.current\(\);/);
});

test("a failed Wait for me says so instead of silently re-enabling", () => {
  assert.match(
    approvals,
    /actOnRequest\(approvalId, "hold"\)\.catch\(\(e\) => \{\s*setHolding\(false\);\s*showToast\(errorText\(e, "hold this question"\)\);/,
  );
});
