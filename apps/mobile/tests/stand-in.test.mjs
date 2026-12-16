// #246: past the paired computer's reconnect grace, the nearest live member stands in for it: unrouted calls, the
// new-chat default and the lookup of a thread no list knows follow it. Nothing changes while the paired computer answers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { firstOwner, locateOrder, nextStandIn, rememberedForDraft } from "../src/machines/standIn.ts";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const vps = { machineId: "vps", live: true, latencyMs: 80 };
const pc = { machineId: "pc", live: true, latencyMs: 20 };
const nas = { machineId: "nas", live: false, latencyMs: 5 };

test("no stand-in while the paired computer answers or is inside its grace", () => {
  assert.equal(nextStandIn(undefined, true, [vps, pc]), undefined);
  assert.equal(nextStandIn("pc", true, [vps, pc]), undefined, "home returns at once when the paired computer answers");
});

test("past the grace the nearest live member stands in, never an away one", () => {
  assert.equal(nextStandIn(undefined, false, [vps, pc, nas]), "pc");
  assert.equal(nextStandIn(undefined, false, [nas]), undefined);
  assert.equal(nextStandIn(undefined, false, []), undefined);
});

test("the stand-in is sticky while it stays live, and moves on only when it goes away", () => {
  const faster = { ...vps, latencyMs: 1 };
  assert.equal(nextStandIn("pc", false, [faster, pc]), "pc", "a nearer member does not take over");
  assert.equal(nextStandIn("pc", false, [vps, { ...pc, live: false }]), "vps");
  assert.equal(nextStandIn("gone", false, [vps, pc]), "pc", "a removed stand-in is replaced");
});

test("a thread no list knows is asked of every live machine, the stand-in first", async () => {
  assert.deepEqual(locateOrder("vps", [pc, nas, vps]), ["vps", "pc"]);
  assert.deepEqual(locateOrder(undefined, [vps, pc]), ["pc", "vps"]);
  const asked = [];
  const owner = await firstOwner(["vps", "pc"], async (id) => {
    asked.push(id);
    if (id === "vps") throw new Error("offline");
    return id === "pc";
  });
  assert.equal(owner, "pc");
  assert.deepEqual(asked.sort(), ["pc", "vps"], "both are asked at once; a failure counts as no");
  assert.equal(await firstOwner(["vps", "pc"], async () => false), undefined);
  assert.equal(await firstOwner([], async () => true), undefined);
});

test("several owners: the first in order wins, whichever answers first", async () => {
  const slow = (value, ms) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
  assert.equal(await firstOwner(["vps", "pc"], (id) => slow(true, id === "vps" ? 20 : 0)), "vps");
});

test("a new chat follows the stand-in unless a machine was picked by hand this session", () => {
  const usable = ["pc", "vps"];
  assert.equal(rememberedForDraft({ remembered: "mac", pickedThisSession: false, standIn: "pc", usable }), "pc");
  assert.equal(rememberedForDraft({ remembered: "vps", pickedThisSession: true, standIn: "pc", usable }), "vps");
  assert.equal(rememberedForDraft({ remembered: "mac", pickedThisSession: false, standIn: undefined, usable }), "mac", "unchanged while the paired computer answers");
  assert.equal(rememberedForDraft({ remembered: "mac", pickedThisSession: false, standIn: "nas", usable }), "mac", "a stand-in without the project leaves the default alone");
});

test("the app routes unrouted calls, unlisted threads, shared data and new chats through the stand-in", () => {
  const runtime = source("src/state/runtime.ts");
  assert.match(runtime, /hub\.standIn\(\)/);
  assert.match(runtime, /hub\.locateThread\(/);
  const target = source("src/state/machineTarget.ts");
  assert.match(target, /rememberedForDraft\(/);
  assert.match(target, /pickedThisSession/);
});
