// The joining device's side of pairing: an immediate token, or a wait for the host's approval.
import test from "node:test";
import assert from "node:assert/strict";
import { PairingError, pairWithCode } from "../src/pairWithCode.ts";

const BASE = "https://host.example";
const later = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A host whose answers are scripted per path; every request is recorded. */
function host(answers) {
  const requests = [];
  const fetch = async (url, init) => {
    const path = url.slice(BASE.length);
    const body = JSON.parse(init.body);
    requests.push({ path, body, redirect: init.redirect });
    const next = answers[path].shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, requests };
}

const noSleep = async () => {};

test("a code without approval pairs at once, as before", async () => {
  const { fetch, requests } = host({ "/pair": [json(200, { token: "t", environment_id: "env", scopes: [] })] });
  const paired = await pairWithCode({ base: BASE, code: " 123456 ", deviceName: "Phone", expectedEnvironmentId: "env", fetch, sleep: noSleep });
  assert.equal(paired.token, "t");
  assert.deepEqual(requests, [{ path: "/pair", body: { code: "123456", device_name: "Phone" }, redirect: "error" }]);
});

test("a held device waits, sends only its claim, and gets the token once approved", async () => {
  let told = null;
  const { fetch, requests } = host({
    "/pair": [json(202, { claim: "secret-claim", environment_id: "env", expires_at: later(10) })],
    "/pair/claim": [
      json(202, { environment_id: "env", expires_at: later(10) }),
      new TypeError("network dropped"),
      json(503, {}),
      json(200, { token: "t", environment_id: "env", scopes: [] }),
    ],
  });
  const paired = await pairWithCode({
    base: BASE,
    code: "123456",
    deviceName: "Phone",
    expectedEnvironmentId: "env",
    onAwaitingApproval: (expiresAt) => (told = expiresAt),
    fetch,
    sleep: noSleep,
  });
  assert.equal(paired.token, "t");
  assert.ok(told, "the app is told it is waiting");
  const claims = requests.filter((r) => r.path === "/pair/claim");
  assert.equal(claims.length, 4);
  assert.ok(claims.every((r) => r.body.claim === "secret-claim" && !("code" in r.body) && r.redirect === "error"));
});

test("a host with another identity is refused before the device waits", async () => {
  const { fetch, requests } = host({ "/pair": [json(202, { claim: "c", environment_id: "imposter", expires_at: later(10) })] });
  await assert.rejects(
    pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", expectedEnvironmentId: "env", fetch, sleep: noSleep }),
    (e) => e instanceof PairingError && e.reason === "mismatch",
  );
  assert.equal(requests.length, 1, "the claim is never sent to it");
  const approved = host({
    "/pair": [json(202, { claim: "c", environment_id: "env", expires_at: later(10) })],
    "/pair/claim": [json(200, { token: "t", environment_id: "imposter", scopes: [] })],
  });
  await assert.rejects(
    pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", expectedEnvironmentId: "env", fetch: approved.fetch, sleep: noSleep }),
    (e) => e.reason === "mismatch",
  );
});

test("rejection, a lapsed request and stopping the wait each end with their own reason", async () => {
  const held = (claimAnswers) =>
    host({ "/pair": [json(202, { claim: "c", environment_id: "env", expires_at: later(10) })], "/pair/claim": claimAnswers });
  const run = (h, extra = {}) => pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", fetch: h.fetch, sleep: noSleep, ...extra });
  await assert.rejects(run(held([json(403, {})])), (e) => e.reason === "rejected");
  await assert.rejects(run(held([json(401, {})])), (e) => e.reason === "lapsed");
  const controller = new AbortController();
  controller.abort();
  const stopped = held([]);
  await assert.rejects(
    run(stopped, { signal: controller.signal }),
    (e) => e.reason === "not_sent" && /before the code was sent/.test(e.message),
  );
  assert.equal(stopped.requests.length, 0, "a stopped wait never sends the pairing code");
  // The host never answers 200: the wait ends a little after the request's own deadline.
  let clock = Date.now();
  const stuck = held(Array.from({ length: 50 }, () => json(202, { environment_id: "env", expires_at: later(10) })));
  await assert.rejects(
    run(stuck, { now: () => clock, sleep: async () => void (clock += 5 * 60000) }),
    (e) => e.reason === "lapsed",
  );
});

test("the first answer's failures say what to do", async () => {
  for (const [status, reason] of [[401, "incorrect"], [429, "rate_limited"], [400, "reserved_name"], [500, "failed"]]) {
    const { fetch } = host({ "/pair": [json(status, {})] });
    await assert.rejects(pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", fetch, sleep: noSleep }), (e) => e.reason === reason && e.status === status);
  }
  const { fetch } = host({ "/pair": [json(202, { environment_id: "env", expires_at: later(10) })] });
  await assert.rejects(pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", fetch, sleep: noSleep }), (e) => e.reason === "incomplete");
});

test("a held answer without a readable expiry is incomplete, never a wait with no deadline", async () => {
  for (const expires_at of [undefined, "soon"]) {
    let told = false;
    const { fetch, requests } = host({ "/pair": [json(202, { claim: "c", environment_id: "env", expires_at })] });
    await assert.rejects(
      pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", fetch, sleep: noSleep, onAwaitingApproval: () => (told = true) }),
      (e) => e instanceof PairingError && e.reason === "incomplete",
    );
    assert.equal(told, false, "the app is not told to wait");
    assert.equal(requests.length, 1, "the claim is never polled");
  }
});

test("stopping interrupts a claim request and the wait between polls", async () => {
  // The claim request hangs until its signal aborts, as a real fetch does.
  const hanging = new AbortController();
  let claimSignal = null;
  const fetch = async (url, init) => {
    if (url.endsWith("/pair")) return json(202, { claim: "c", environment_id: "env", expires_at: later(10) });
    claimSignal = init.signal;
    return new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  };
  const waiting = pairWithCode({ base: BASE, code: "123456", deviceName: "Phone", fetch, sleep: noSleep, signal: hanging.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(claimSignal, "the claim request started");
  hanging.abort();
  await assert.rejects(waiting, (e) => e instanceof PairingError && e.reason === "aborted");

  // The pause between polls ends at once when the wait is stopped.
  const sleeping = new AbortController();
  const held = host({ "/pair": [json(202, { claim: "c", environment_id: "env", expires_at: later(10) })], "/pair/claim": [] });
  const paused = pairWithCode({
    base: BASE,
    code: "123456",
    deviceName: "Phone",
    fetch: held.fetch,
    sleep: () => new Promise(() => {}),
    signal: sleeping.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  sleeping.abort();
  await assert.rejects(paused, (e) => e instanceof PairingError && e.reason === "aborted");
  assert.equal(held.requests.length, 1, "the claim is never polled after stopping");
});
