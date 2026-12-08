import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSettings } from "../src/settingsShape.ts";

test("a provider entry the daemon sent without env reads as an empty env", () => {
  // The daemon skips empty maps: an Antigravity entry with an account and no key has no `env`.
  const settings = normalizeSettings({ providers: { antigravity: { accounts: { a: { label: "A" } } }, codex: { env: { X: "1" } } } });
  assert.deepEqual(settings.providers.antigravity.env, {});
  assert.equal(settings.providers.antigravity.env.GEMINI_API_KEY, undefined);
  assert.deepEqual(settings.providers.codex.env, { X: "1" });
});

test("settings without providers pass through", () => {
  assert.equal(normalizeSettings(undefined), undefined);
  assert.deepEqual(normalizeSettings({}), {});
});
