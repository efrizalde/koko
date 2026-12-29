import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const { machineUpdateIdleText, machineUpdateOffer } = await import("../src/machines/settingsModel.ts");

const card = (extra = {}) => ({
  name: "Studio PC",
  status: "online",
  version: "0.5.3",
  update: {
    status: "available",
    message: "",
    current_version: "0.5.3",
    latest_version: "0.5.4",
    target_version: null,
    busy_thread: null,
    checked_at: null,
  },
  ...extra,
});

test("an available update offers an inline update naming the version change", () => {
  const offer = machineUpdateOffer(card());
  assert.equal(offer.subtitle, "Update available: 0.5.4");
  assert.equal(offer.title, "Update Studio PC?");
  assert.match(offer.message, /Studio PC goes from 0\.5\.3 to 0\.5\.4\./);
  assert.match(offer.message, /Running work waits, then the machine restarts\./);
});

test("a busy machine names the running work in the confirmation", () => {
  const offer = machineUpdateOffer(card({ update: { ...card().update, busy_thread: "Fix the build" } }));
  assert.match(offer.message, /running “Fix the build”/);
  assert.match(offer.message, /waits for that work/);
});

test("offline and paused machines get no offer and never read as current", () => {
  for (const status of ["offline", "paused"]) {
    assert.equal(machineUpdateOffer(card({ status })), null);
    assert.match(machineUpdateIdleText(card({ status })), /Version not verified\./);
  }
});

test("no reported update means no offer", () => {
  assert.equal(machineUpdateOffer(card({ update: null })), null);
  assert.equal(machineUpdateOffer(card({ update: { ...card().update, status: "current" } })), null);
  assert.equal(machineUpdateIdleText(card({ update: null })), "Check for updates");
});
