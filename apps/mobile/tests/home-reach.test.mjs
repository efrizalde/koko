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
const { homeReach } = await import("../src/state/homeReach.ts");
const { FAILOVER_AFTER_MS, FAILOVER_EVERY_MS, shouldTryOtherAddresses } = await import("../src/state/addressFailover.ts");

const mac = (status, phase) => ({ status, isLocal: true, phase });
const other = (status, phase) => ({ status, isLocal: false, phase });

test("Home works when the phone's computer answers, or when another machine of the network does", () => {
  assert.deepEqual(homeReach("open", [mac("online", "live")]), { connected: true, answering: true, reachable: true, reconnecting: false });
  assert.deepEqual(homeReach("reconnecting", []), { connected: false, answering: false, reachable: false, reconnecting: false }, "nothing saved yet");
  assert.deepEqual(homeReach("reconnecting", [mac("offline", "offline")]), { connected: false, answering: false, reachable: false, reconnecting: false }, "one computer, away");
  // The reported case: the Mac reads offline, kdi-vps and SatyaMas are up, instabox is away.
  const network = [mac("offline", "offline"), other("online", "live"), other("offline", "offline"), other("needs-update", "live")];
  assert.deepEqual(homeReach("reconnecting", network), { connected: false, answering: true, reachable: true, reconnecting: false });
  assert.deepEqual(homeReach("failed", [mac("offline", "offline"), other("relaying", "live")]), { connected: false, answering: true, reachable: true, reconnecting: false });
  assert.deepEqual(homeReach("reconnecting", [mac("offline", "offline"), other("offline", "offline"), other("paused", "final"), other("unpaired", "final")]), { connected: false, answering: false, reachable: false, reconnecting: false });
});

test("a brief drop keeps Home through its grace, with one quiet line past settling (#434)", () => {
  // One machine settling: Home stays exactly as it was, nothing shown, but nothing answers for a send yet.
  assert.deepEqual(homeReach("reconnecting", [mac("online", "settling")]), { connected: false, answering: false, reachable: true, reconnecting: false });
  // Past the settling grace the quiet line shows instead of the connections screen.
  assert.deepEqual(homeReach("reconnecting", [mac("reconnecting", "reconnecting")]), { connected: false, answering: false, reachable: true, reconnecting: true });
  // The window ran out, or it cannot return on its own: the offline problem replaces Home at once.
  assert.deepEqual(homeReach("reconnecting", [mac("offline", "offline")]), { connected: false, answering: false, reachable: false, reconnecting: false });
  assert.deepEqual(homeReach("failed", [mac("unpaired", "final")]), { connected: false, answering: false, reachable: false, reconnecting: false });
  // A final socket failure wins over a stale grace phase.
  assert.deepEqual(homeReach("failed", [mac("reconnecting", "settling")]), { connected: false, answering: false, reachable: false, reconnecting: false });
  assert.deepEqual(homeReach("closed", [mac("reconnecting", "reconnecting")]), { connected: false, answering: false, reachable: false, reconnecting: false });
  // Another machine answering covers the drop: no line, sends go through the network as before.
  assert.deepEqual(homeReach("reconnecting", [mac("reconnecting", "reconnecting"), other("online", "live")]), { connected: false, answering: true, reachable: true, reconnecting: false });
  // Several machines, none answering, the phone's own still in grace: Home stays with the quiet line.
  assert.deepEqual(homeReach("reconnecting", [mac("reconnecting", "reconnecting"), other("offline", "offline")]), { connected: false, answering: false, reachable: true, reconnecting: true });
});

test("the other addresses are tried once the saved one has failed for a while, at most every few seconds, never for a refused credential", () => {
  const now = 1_000_000;
  const base = { status: "reconnecting", downSince: now - FAILOVER_AFTER_MS, lastTry: 0, trying: false, now };
  assert.equal(shouldTryOtherAddresses(base), true);
  assert.equal(shouldTryOtherAddresses({ ...base, downSince: now - FAILOVER_AFTER_MS + 1 }), false, "a short drop reconnects by itself");
  assert.equal(shouldTryOtherAddresses({ ...base, downSince: undefined }), false);
  assert.equal(shouldTryOtherAddresses({ ...base, status: "open" }), false);
  assert.equal(shouldTryOtherAddresses({ ...base, status: "closed" }), false);
  assert.equal(shouldTryOtherAddresses({ ...base, status: "idle" }), false);
  assert.equal(shouldTryOtherAddresses({ ...base, trying: true }), false, "one round at a time");
  assert.equal(shouldTryOtherAddresses({ ...base, lastTry: now - FAILOVER_EVERY_MS + 1 }), false);
  assert.equal(shouldTryOtherAddresses({ ...base, lastTry: now - FAILOVER_EVERY_MS }), true);
  assert.equal(shouldTryOtherAddresses({ ...base, status: "failed", downSince: now }), true, "a final failure of this address tries the others at once");
  assert.equal(shouldTryOtherAddresses({ ...base, status: "failed", failure: "auth" }), false, "the same computer refuses the same token");
});
