import test from "node:test";
import assert from "node:assert/strict";
import { MachineSet, OfflineError, RELAY_AUTH_HEADER, UnknownMachineError, fetchProbe, kokoClientFactory, randomNonce, relayHeadersFor } from "../src/machines.ts";
import { MachineCache } from "../src/machineCache.ts";
import { scopedKey } from "../src/machineMerge.ts";
import { routeId } from "../src/machineRoutes.ts";
import { fakeWorld, manualClock, memoryCacheStorage, memoryCredentials, memoryStore, verifyProof } from "./machine-fakes.mjs";

const T = "https://100.64.0.2:4173"; // b on the tailnet
const A = "https://b.example.com"; // b advertised
const tailnet = (url) => ({ kind: "direct_tailnet", url });
const advertised = (url) => ({ kind: "direct_advertised", url });
const rec = (machineId, routes, extra = {}) => ({ machineId, name: machineId, routes, member: true, ...extra });
const card = (machine_id, extra = {}) => ({ machine_id, name: machine_id, os: "linux", status: "online", ...extra });
const project = (id, name, root) => ({ id, name, path: `/w/${name}`, is_git: true, brief_in_all_threads: false, repo: { root_commit: root }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
const thread = (id, project_id, updated_at, extra = {}) => ({ id, project_id, title: id, updated_at, ...extra });

function setup({ records = [], credentials = {}, cacheText, ...options } = {}) {
  const clock = manualClock();
  const world = fakeWorld(clock);
  const store = memoryStore(records);
  const creds = memoryCredentials(credentials);
  const storage = memoryCacheStorage(cacheText);
  const cache = new MachineCache(storage);
  const set = new MachineSet({
    store,
    credentials: creds,
    deviceId: "phone-1",
    verifyProof,
    transport: world.transport,
    clock,
    cache,
    ...options,
  });
  return { clock, world, store, creds, storage, cache, set };
}

const urlsOf = (world, machineId) => world.clients.filter((c) => c.machineId === machineId).map((c) => c.url);
const probesTo = (world, prefix) => world.probes.filter((u) => u.startsWith(prefix));

test("routes are tried in order: the first that verifies is kept", async () => {
  const { world, set, store } = setup({
    records: [rec("b", [advertised(A), tailnet(T)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(T, "b", { online: false });
  world.host(A, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  // Ordered by kind, whatever order the record listed them in: tailnet first, then advertised.
  assert.deepEqual(world.probes.map((u) => new URL(u).origin), [T, A]);
  assert.deepEqual(urlsOf(world, "b"), [A]);
  assert.equal(world.clients[0].token, "tok-b");
  const connection = set.connection("b");
  assert.equal(connection.status, "online");
  assert.equal(connection.route.kind, "direct_advertised");
  assert.ok(set.clientFor("b"));
  assert.equal(store.records[0].signingKey, "key-b");
  set.dispose();
});

test("a key mismatch is fatal for the route: no credential is sent, and the route is never tried again", async () => {
  const { world, set, store, clock } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  // Something else answers at the tailnet address, claiming to be machine x.
  world.host(T, "b", { answerAs: { machineId: "x", key: "key-x" } });
  world.host(A, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.deepEqual(urlsOf(world, "b"), [A], "the token only ever went to the machine that proved who it was");
  assert.ok(world.clients.every((c) => c.url !== T));
  assert.deepEqual(store.records[0].blockedRoutes, [routeId(tailnet(T))]);
  assert.equal(set.connection("b").status, "online");

  // Nothing retries it silently, not a reconnect and not the periodic probe for better routes.
  const before = probesTo(world, T).length;
  await set.setPaused("b", true);
  await set.setPaused("b", false);
  await set.networkChanged();
  await clock.advance(10 * 60_000);
  assert.equal(probesTo(world, T).length, before);
  assert.ok(world.clients.every((c) => c.url !== T));

  // Until the user says so.
  world.host(T, "b");
  await set.clearBlockedRoutes("b", tailnet(T));
  assert.equal(set.connection("b").route.url, T);
  set.dispose();
});

test("when every address answers as someone else the machine is offline and no token leaves", async () => {
  const { world, set } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(T, "b", { answerAs: { machineId: "c", key: "key-c" } });
  world.host(A, "b", { answerAs: { machineId: "b", key: "key-evil" } }); // right id, wrong key
  await set.ensureAll();
  assert.equal(world.clients.length, 0);
  const connection = set.connection("b");
  assert.equal(connection.status, "offline");
  assert.equal(connection.error.code, "identity_mismatch");
  assert.equal(connection.error.message, "This address answered as a different machine");
  assert.throws(() => set.clientFor("b"), OfflineError);
  set.dispose();
});

test("the first key a machine proves is pinned; later another key is refused", async () => {
  const { world, set, store } = setup({ records: [rec("b", [tailnet(T)])], credentials: { b: "tok-b" } });
  const host = world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(store.records[0].signingKey, "key-b");
  await set.setPaused("b", true);
  host.answerAs = { machineId: "b", key: "key-evil" };
  await set.setPaused("b", false);
  assert.equal(set.connection("b").status, "offline");
  assert.equal(world.clients.length, 1, "no second client: the changed key was refused before any token");
  set.dispose();
});

test("pinPolicy require never connects to a machine whose key was not given", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)])], credentials: { b: "tok-b" }, pinPolicy: "require" });
  world.host(T, "b");
  await set.ensureAll();
  assert.equal(world.probes.length, 0);
  assert.equal(world.clients.length, 0);
  assert.equal(set.connection("b").error.code, "unpinned");
  set.dispose();
});

test("a stale proof is not an identity failure: nothing is blocked and the next route is tried", async () => {
  const { world, set, store, clock } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(T, "b", { staleBy: 120_000 });
  world.host(A, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").route.url, A);
  assert.equal(store.records[0].blockedRoutes, undefined);
  set.dispose();
});

test("public plain-HTTP addresses are never used", async () => {
  const { world, set } = setup({ records: [rec("b", [advertised("http://example.com:4173")])], credentials: { b: "tok-b" } });
  world.host("http://example.com:4173", "b");
  await set.ensureAll();
  assert.equal(world.probes.length, 0);
  assert.equal(world.clients.length, 0);
  assert.equal(set.connection("b").error.code, "insecure_route");
  set.dispose();
});

test("private LAN plain-HTTP routes require opt-in and learned LAN routes never silently downgrade HTTPS", async () => {
  const lan = "http://192.168.1.25:4173";
  const tls = "https://b.example.com:4173";
  // Without opt-in, LAN cleartext is refused before any probe or socket open.
  const denied = setup({ records: [rec("b", [advertised(lan)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  denied.world.host(lan, "b");
  await denied.set.ensureAll();
  assert.equal(denied.world.probes.length, 0);
  assert.equal(denied.world.clients.length, 0);
  assert.equal(denied.set.connection("b").error.code, "insecure_route");
  denied.set.dispose();

  // With explicit opt-in on the saved record, the saved LAN route connects.
  const optedIn = setup({ records: [rec("b", [advertised(lan)], { signingKey: "key-b", allowLanCleartext: true })], credentials: { b: "tok-b" } });
  optedIn.world.host(lan, "b");
  optedIn.world.lists("b", [], []);
  await optedIn.set.ensureAll();
  assert.equal(optedIn.set.connection("b").status, "online");
  assert.equal(optedIn.set.connection("b").route.url, lan);
  optedIn.set.dispose();

  // Even if peer gossip advertises a LAN plain route on a Tailscale/HTTPS machine, alternateRoutes/failover never downgrades to it.
  const downgrades = setup({
    records: [rec("b", [advertised(tls)], { signingKey: "key-b", allowLanCleartext: true })],
    credentials: { b: "tok-b" },
  });
  downgrades.world.host(tls, "b");
  downgrades.world.host(lan, "b");
  downgrades.world.lists("b", [], []);
  await downgrades.set.ensureAll();
  downgrades.set["learn"](downgrades.set["slots"].get("b"), [{ kind: "direct_advertised", url: lan }]);
  const alts = await downgrades.set.alternateRoutes("b", [tls]);
  assert.deepEqual(alts, []);
  downgrades.set.dispose();
});

test("a machine only reachable through a member is relayed, and shown as relaying", async () => {
  const { world, set } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host("https://100.64.0.1:4173/relay/b", "b");
  world.lists("a", [], []);
  world.lists("b", [project("p", "x", "r1")], [thread("t", "p", "2026-10-28T10:00:00Z")]);
  await set.ensureAll();
  assert.equal(set.connection("a").status, "online");
  const b = set.connection("b");
  assert.equal(b.status, "relaying");
  assert.equal(b.relayVia, "a");
  assert.equal(b.route.kind, "relay");
  assert.ok(world.probes.some((u) => u.startsWith("https://100.64.0.1:4173/relay/b/http/.well-known/koko/machine?nonce=")));
  const relayProbe = world.probeCalls.find((call) => call.url.startsWith("https://100.64.0.1:4173/relay/b/http/"));
  assert.deepEqual(relayProbe.headers, { [RELAY_AUTH_HEADER]: "Bearer tok-a" }, "the identity check carries the relay member's token, and no other credential");
  const directProbe = world.probeCalls.find((call) => call.url.startsWith("https://100.64.0.1:4173/.well-known/"));
  assert.equal(directProbe.headers, undefined, "a direct identity check carries no credential");
  assert.deepEqual(urlsOf(world, "b"), ["https://100.64.0.1:4173/relay/b"]);
  assert.equal(world.clients.find((c) => c.machineId === "b").token, "tok-b", "the relay carries b's own token; the member never sees it as its own");
  assert.equal(set.merged().threads.all.length, 1);
  set.dispose();
});

test("a relay route is opened with the relay member's own token beside the target's", async () => {
  const { world, set } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host("https://100.64.0.1:4173/relay/b", "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  await set.ensureAll();
  const direct = world.clients.find((c) => c.machineId === "a");
  const relayed = world.clients.find((c) => c.machineId === "b");
  assert.equal(direct.relayToken, undefined, "a direct route carries no relay token");
  assert.equal(relayed.token, "tok-b");
  assert.equal(relayed.relayToken, "tok-a", "the member authenticates the caller with its own token");
  set.dispose();
});

test("cleartext relay consent follows only the member's saved underlying route", async () => {
  const member = "http://member.example.ts.net:4173";
  const relay = `${member}/relay/b`;
  for (const allowLanCleartext of [true, false]) {
    const { set, world } = setup({
      records: [
        rec("a", [tailnet(member)], { signingKey: "key-a", allowLanCleartext }),
        rec("b", allowLanCleartext ? [] : [{ kind: "relay", url: relay, via: "a" }], { signingKey: "key-b", allowLanCleartext: true }),
      ],
      credentials: { a: "tok-a", b: "tok-b" },
      localMachineId: "a",
    });
    world.host(member, "a");
    world.host(relay, "b");
    world.lists("a", [], []);
    world.lists("b", [], []);
    await set.ensureAll();
    const opened = world.clients.find((client) => client.machineId === "b");
    assert.equal(opened?.url, allowLanCleartext ? relay : undefined);
    assert.equal(opened?.allowLanCleartext, allowLanCleartext ? true : undefined);
    set.dispose();
  }
});

test("a relay route without a token for its member does not open", async () => {
  const { world, set, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host("https://100.64.0.1:4173/relay/b", "b");
  world.lists("a", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "relaying");

  // The member stays connected, but its stored token is gone: the relay route
  // answers unreachable and sends no identity probe at all.
  creds.tokens.delete("a");
  const probesBefore = world.probes.filter((u) => u.includes("/relay/b/")).length;
  const clientsBefore = world.clients.filter((c) => c.machineId === "b").length;
  await set.setPaused("b", true);
  await set.setPaused("b", false);
  assert.equal(world.probes.filter((u) => u.includes("/relay/b/")).length, probesBefore, "no identity probe is sent without the member's token");
  assert.equal(world.clients.filter((c) => c.machineId === "b").length, clientsBefore, "no client is made without the member's token");
  assert.notEqual(set.connection("b").status, "relaying");
  assert.equal(set.connection("b").error.code, "unreachable");
  set.dispose();
});

test("a relay route naming another address is not probed with the member's token", async () => {
  const { world, set } = setup({
    records: [
      rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }),
      rec("b", [{ kind: "relay", url: "https://100.64.0.9:4173/relay/b", via: "a" }], { signingKey: "key-b" }),
    ],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  // The member's own relay address does not answer for b; another address claims to relay to it.
  world.host("https://100.64.0.1:4173/relay/b", "b", { online: false });
  world.host("https://100.64.0.9:4173/relay/b", "b");
  world.lists("a", [], []);
  await set.ensureAll();
  assert.equal(world.probes.some((u) => u.startsWith("https://100.64.0.9:4173/")), false, "the member's token is only sent to the member that minted it");
  assert.equal(world.clients.some((c) => c.machineId === "b"), false);
  assert.equal(set.connection("b").status, "offline");
  set.dispose();
});

test("fetchProbe sends the relay header beside accept, and nothing extra on a direct probe", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ machine_id: "b" }) };
  };
  try {
    await fetchProbe("https://100.64.0.1:4173/relay/b/http/.well-known/koko/machine?nonce=n", {
      timeoutMs: 1000,
      headers: { [RELAY_AUTH_HEADER]: "Bearer tok-a" },
    });
    await fetchProbe("https://100.64.0.2:4173/.well-known/koko/machine?nonce=n", { timeoutMs: 1000 });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(calls[0].init.headers, { accept: "application/json", [RELAY_AUTH_HEADER]: "Bearer tok-a" });
  assert.deepEqual(calls[1].init.headers, { accept: "application/json" });
});

test("the default client sends the relay member's token in X-Koko-Relay-Auth and the target's in Authorization", () => {
  const opened = [];
  const createSocket = (url, token, headers) => {
    opened.push({ url, token, headers });
    return { close() {}, send() {} };
  };
  const create = kokoClientFactory(createSocket);
  const record = { machineId: "b", name: "b", routes: [], member: true };

  const relay = create({ record, route: { kind: "relay", url: "https://100.64.0.1:4173/relay/b", via: "a" }, token: "tok-b", relayToken: "tok-a" });
  relay.connect();
  relay.close();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, "wss://100.64.0.1:4173/relay/b/ws");
  assert.equal(opened[0].token, "tok-b", "Authorization stays the end-to-end token");
  assert.deepEqual(opened[0].headers, { [RELAY_AUTH_HEADER]: "Bearer tok-a" });
  assert.equal(RELAY_AUTH_HEADER.toLowerCase(), "x-koko-relay-auth", "the header the daemon reads");

  const direct = create({ record, route: { kind: "direct_tailnet", url: T }, token: "tok-b" });
  direct.connect();
  direct.close();
  assert.equal(opened[1].headers, undefined, "a direct route sends no relay header");

  // A relay needs both tokens and a socket that can set headers.
  assert.throws(() => create({ record, route: { kind: "relay", url: "https://100.64.0.1:4173/relay/b", via: "a" }, token: "tok-b" }));
  assert.throws(() => kokoClientFactory()({ record, route: { kind: "relay", url: "https://100.64.0.1:4173/relay/b", via: "a" }, token: "tok-b", relayToken: "tok-a" }));
  assert.equal(relayHeadersFor(undefined), undefined);
});

test("a relay is only offered through members that are connected", async () => {
  const { world, set } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
  });
  world.host("https://100.64.0.1:4173", "a", { online: false });
  world.host("https://100.64.0.1:4173/relay/b", "b");
  await set.ensureAll();
  assert.equal(set.connection("b").status, "offline");
  assert.equal(set.connection("b").error.code, "no_route");
  set.dispose();
});

test("a machine with no token gets one minted through a member, along with its routes", async () => {
  const { world, set, creds, store } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [], { signingKey: "key-b" })],
    credentials: { a: "tok-a" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  const grants = [];
  world.on("a", "network.client_grant", (params) => {
    grants.push(params);
    return { token: "minted-b", scopes: [], routes: [tailnet(T)] };
  });
  await set.ensureAll();
  assert.deepEqual(grants, [{ machine_id: "b", device_id: "phone-1" }]);
  assert.equal(creds.tokens.get("b"), "minted-b");
  assert.equal(world.clients.find((c) => c.machineId === "b").token, "minted-b");
  assert.equal(set.connection("b").status, "online");
  assert.deepEqual(store.records.find((r) => r.machineId === "b").learned, [tailnet(T)]);
  set.dispose();
});

test("a machine nobody can mint a token for is unpaired and gets no connection", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })] });
  world.host(T, "b");
  await set.ensureAll();
  assert.equal(set.connection("b").status, "unpaired");
  assert.equal(set.connection("b").error.code, "unpaired");
  assert.equal(world.clients.length, 0);
  assert.equal(world.probes.length, 0, "nothing is probed without a credential to use");
  set.dispose();
});

test("a token the machine revoked is replaced by a fresh one through a member", async () => {
  const { world, set, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "old" },
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b", { rejectToken: (token) => token === "old" });
  world.lists("a", [], []);
  world.lists("b", [], []);
  world.on("a", "network.client_grant", () => ({ token: "new", scopes: [], routes: [] }));
  await set.ensureAll();
  assert.equal(creds.tokens.get("b"), "new");
  assert.equal(set.connection("b").status, "online");
  assert.equal(world.clients.filter((c) => c.machineId === "b").at(-1).token, "new");
  set.dispose();
});

test("a host that revoked this device with no member to mint through is terminal: key dropped, no background retries", async () => {
  const { world, set, clock, creds } = setup({
    records: [rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { b: "dead" },
  });
  world.host(T, "b", { rejectToken: () => true });
  await set.ensureAll();
  assert.equal(set.connection("b").status, "unpaired");
  assert.equal(set.connection("b").error.code, "unpaired");
  assert.equal(creds.tokens.has("b"), false, "the dead key is dropped");
  const probesBefore = probesTo(world, T).length;
  const clientsBefore = world.clients.length;
  await clock.advance(30 * 60_000);
  await set.networkChanged();
  await clock.advance(30 * 60_000);
  assert.equal(probesTo(world, T).length, probesBefore, "background work does not knock again");
  assert.equal(world.clients.length, clientsBefore, "no route is retried as if unreachable");
  set.dispose();
});

test("a refused token that another window already replaced is not discarded, and nothing is minted", async () => {
  const { world, set, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "old" },
  });
  world.host("https://100.64.0.1:4173", "a");
  // While this window was refused with "old", another window minted "fresh" (which revoked "old") and saved it.
  world.host(T, "b", { rejectToken: (token) => { if (token !== "old") return false; creds.tokens.set("b", "fresh"); return true; } });
  world.lists("a", [], []);
  world.lists("b", [], []);
  let grants = 0;
  world.on("a", "network.client_grant", () => { grants += 1; return { token: "minted", scopes: [], routes: [] }; });
  await set.ensureAll();
  assert.equal(grants, 0);
  assert.equal(creds.tokens.get("b"), "fresh");
  assert.equal(set.connection("b").status, "online");
  assert.equal(world.clients.filter((c) => c.machineId === "b").at(-1).token, "fresh");
  set.dispose();
});

test("tokens for a machine are minted at most once a minute, and less often while they keep being refused", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "old" },
  });
  world.host("https://100.64.0.1:4173", "a");
  // Every token is refused, as if another window kept replacing it.
  world.host(T, "b", { rejectToken: () => true });
  world.lists("a", [], []);
  const grants = [];
  world.on("a", "network.client_grant", () => { grants.push(clock.now()); return { token: `minted-${grants.length}`, scopes: [], routes: [] }; });
  await set.ensureAll();
  assert.equal(grants.length, 1);
  assert.notEqual(set.connection("b").status, "online");
  assert.match(set.connection("b").error.message, /try again in a minute/);
  // Retries keep coming on the usual backoff; mints do not follow each one.
  for (let i = 0; i < 30; i++) await clock.advance(60_000);
  assert.ok(grants.length >= 2, `${grants.length} mints in half an hour`);
  assert.ok(grants.length <= 6, `${grants.length} mints in half an hour`);
  for (let i = 1; i < grants.length; i++) assert.ok(grants[i] - grants[i - 1] >= 60_000, "never two mints within a minute");
  // The waits grow while the refusals go on.
  const gaps = grants.slice(1).map((at, i) => at - grants[i]);
  assert.ok(gaps.at(-1) >= gaps[0], `${gaps}`);
  set.dispose();
});

test("members found through network.status are added, connected and forgotten when removed anywhere", async () => {
  const { world, set, creds, store, cache } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" })],
    credentials: { a: "tok-a" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [project("p", "x", "r1")], [thread("t", "p", "2026-10-28T10:00:00Z")]);
  let members = [card("a", { time_zone: "Asia/Jakarta" }), card("b", { name: "satyamas", os: "windows", time_zone: "Europe/Berlin" })];
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members }));
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  world.on("a", "network.client_grant", () => ({ token: "tok-b", scopes: [], routes: [tailnet(T)], signing_key: "key-b" }));
  await set.ensureAll();
  await set.flush();
  assert.deepEqual(set.connections().map((c) => c.record.machineId), ["a", "b"]);
  const b = set.connection("b");
  assert.equal(b.record.name, "satyamas");
  assert.equal(b.record.member, true);
  assert.equal(b.record.timeZone, "Europe/Berlin", "#732: the keeper's zone arrives with presence, before its lists");
  assert.equal(set.merged().machines.find((m) => m.machineId === "b").timeZone, "Europe/Berlin");
  assert.equal(b.status, "online");
  assert.ok(cache.get("b"));
  assert.ok(store.records.some((r) => r.machineId === "b"));

  // A list that does not contain the machine that served it is not trusted.
  members = [card("b")];
  await set.syncMembers();
  assert.ok(set.connection("b"));

  // Removed anywhere: gone here, with its token and cached lists.
  members = [card("a")];
  await set.syncMembers();
  await set.flush();
  assert.equal(set.connection("b"), undefined);
  assert.equal(creds.tokens.has("b"), false);
  assert.equal(cache.get("b"), undefined);
  assert.deepEqual(store.records.map((r) => r.machineId), ["a"]);
  assert.throws(() => set.clientFor("b"), UnknownMachineError);
  assert.ok(world.clients.find((c) => c.machineId === "b").client.closed);
  set.dispose();
});

test("members that are not in the network are never removed by a sync", async () => {
  const { world, set } = setup({
    records: [
      rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }),
      rec("old", [advertised("https://old.example.com")], { member: false, legacyProfileId: "p1" }),
    ],
    credentials: { a: "tok-a", old: "tok-old" },
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host("https://old.example.com", "old", { features: [] });
  world.lists("a", [], []);
  world.lists("old", [], []);
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members: [card("a")] }));
  await set.ensureAll();
  assert.ok(set.connection("old"));
  // A daemon older than the network has no identity document: it is reached on its environment id alone, and shown as needing an update.
  assert.equal(world.probes.some((u) => u.startsWith("https://old.example.com")), false);
  assert.equal(set.connection("old").status, "needs-update");
  set.dispose();
});

test("enabling after startup bootstraps all member:false records without replacing saved SSH routes or credentials", async () => {
  const ssh = { kind: "ssh", url: "http://127.0.0.1:5555" };
  const profile = { target: "me@box", remote_port: 4173, local_port: 5555 };
  const { world, set, clock, creds, store } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { member: false }),
      rec("b", [ssh], { member: false, legacyProfileId: "box", ssh: profile }),
      rec("old", [advertised("https://old.example.com")], { member: false })],
    credentials: { a: "tok-a", b: "saved-ssh-token", old: "tok-old" }, localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(ssh.url, "b");
  world.host("https://old.example.com", "old", { features: [] });
  world.host(T, "c");
  for (const id of ["a", "b", "old", "c"]) world.lists(id, [], []);
  let enabled = false;
  let members = [card("a"), card("b"), card("c", { name: "SatyaMas" })];
  world.on("a", "network.status", () => ({ enabled, self_machine: card("a"), members }));
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  world.on("a", "network.client_grant", () => ({ token: "tok-c", routes: [tailnet(T)], signing_key: "key-c" }));
  await set.ensureAll();
  assert.ok(set.connections().every((c) => !c.record.member));
  enabled = true;
  const primary = world.clients.find((c) => c.machineId === "a").client;
  primary.notify("network.changed", {});
  await clock.advance(300);
  await set.flush();
  assert.deepEqual(set.connections().map((c) => [c.record.machineId, c.record.member]), [["a", true], ["b", true], ["old", false], ["c", true]]);
  assert.deepEqual(set.connection("b").record.routes, [ssh]);
  assert.deepEqual(store.records.find((r) => r.machineId === "b").ssh, profile);
  assert.equal(set.connection("b").record.legacyProfileId, "box");
  assert.equal(creds.tokens.get("b"), "saved-ssh-token");
  assert.equal(set.localMachineId, "a");
  assert.equal(set.connection("c").status, "online");
  assert.equal(world.clients.filter((c) => c.machineId === "b").length, 1);

  // Disable keeps remembered peers and credentials. Re-enable, including on reconnect without
  // a notification, reads a fresh list and drops a genuinely removed member.
  enabled = false;
  await set.syncMembers();
  assert.equal(set.connection("a").record.member, false);
  assert.ok(set.connection("c"));
  assert.equal(creds.tokens.get("c"), "tok-c");
  primary.setStatus("reconnecting");
  enabled = true;
  members = [card("a"), card("b")];
  primary.setStatus("open");
  await clock.advance(300);
  assert.equal(set.connection("a").record.member, true);
  assert.equal(set.connection("c"), undefined);
  assert.equal(creds.tokens.has("c"), false);
  assert.ok(set.connection("old"));
  set.dispose();
});

test("a notification received during a member read reruns it before applying an obsolete removal", async () => {
  const { world, set, clock, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")]), rec("b", [tailnet(T)])],
    credentials: { a: "tok-a", b: "tok-b" }, localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a"); world.host(T, "b");
  world.lists("a", [], []); world.lists("b", [], []);
  let release;
  let pending = false;
  let reads = 0;
  world.on("a", "network.status", async () => {
    reads++;
    const members = pending ? [card("a")] : [card("a"), card("b")];
    if (pending) await new Promise((resolve) => { release = resolve; });
    return { enabled: true, self_machine: card("a"), members };
  });
  await set.ensureAll();
  await clock.advance(300);
  const before = reads;
  pending = true;
  const syncing = set.syncMembers();
  await clock.flush();
  pending = false;
  world.clients.find((c) => c.machineId === "a").client.notify("network.machine.changed", {});
  release();
  await syncing;
  assert.equal(reads - before, 2);
  assert.equal(creds.tokens.get("b"), "tok-b");
  assert.equal(set.connection("b").status, "online");
  assert.equal(world.clients.filter((c) => c.machineId === "b").length, 1);
  set.dispose();
});

test("bootstrap trusts only the active authenticated machine's enabled membership answer", async () => {
  const { world, set } = setup({ records: [rec("a", [tailnet("https://100.64.0.1:4173")], { member: false })], credentials: { a: "tok-a" }, localMachineId: "a" });
  world.host("https://100.64.0.1:4173", "a"); world.lists("a", [], []);
  let status = { enabled: true, self_machine: card("other"), members: [card("other"), card("b")] };
  world.on("a", "network.status", () => status);
  await set.ensureAll();
  assert.equal(set.connection("a").record.member, false);
  assert.equal(set.connection("b"), undefined);
  status = { enabled: true, self_machine: card("a"), members: [card("b")] };
  await set.syncMembers();
  assert.equal(set.connection("b"), undefined);
  status = { enabled: true, removed: true, self_machine: card("a"), members: [card("a"), card("b")] };
  await set.syncMembers();
  assert.equal(set.connection("a").record.member, false);
  assert.equal(set.connection("b"), undefined);
  set.dispose();
});

test("discovery rekeys a saved stand-in before creating a duplicate member", async () => {
  const ssh = { kind: "ssh", url: "http://127.0.0.1:5555" };
  const { world, set, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { member: false }), rec("legacy:box", [ssh], { member: false, legacyProfileId: "box" })],
    credentials: { a: "tok-a", "legacy:box": "saved-token" }, localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a"); world.host(ssh.url, "b");
  world.lists("a", [], []); world.lists("b", [], []);
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members: [card("a"), card("b")] }));
  await set.ensureAll();
  assert.deepEqual(set.connections().map((c) => c.record.machineId), ["a", "b"]);
  assert.deepEqual(set.connection("b").record.routes, [ssh]);
  assert.equal(set.connection("b").record.legacyProfileId, "box");
  assert.equal(creds.tokens.get("b"), "saved-token");
  assert.equal(creds.tokens.has("legacy:box"), false);
  assert.equal(world.clients.length, 2);
  set.dispose();
});

test("moving to a better route keeps the client, its subscriptions and their cursors", async () => {
  const { world, set } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(A, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").route.url, A);
  const client = set.clientFor("b");
  const seen = [];
  const sub = client.subscribeEvents({ project_id: "p" }, (event) => seen.push(event.seq));
  const onA = world.clients.at(-1).client;
  onA.emit(4);
  onA.emit(5);
  let notified = 0;
  client.onNotification("threads.changed", () => notified++);
  onA.notify("threads.changed", {});

  world.host(T, "b"); // the tailnet comes back
  await set.networkChanged();
  const onT = world.clients.at(-1).client;
  assert.equal(world.clients.at(-1).url, T);
  assert.equal(set.connection("b").route.url, T);
  assert.equal(set.clientFor("b"), client, "the same client object");
  assert.equal(onT.subscriptions.length, 1);
  assert.equal(onT.subscriptions[0].params.after_seq, 5, "replay resumes where the old connection stopped");
  assert.equal(onT.subscriptions[0].params.project_id, "p");
  assert.equal(onA.closed, true);
  assert.equal(onA.subscriptions.length, 0);
  onT.emit(6);
  onT.notify("threads.changed", {});
  assert.deepEqual(seen, [4, 5, 6]);
  assert.equal(notified, 2);
  assert.equal(sub.lastSeq, 6);
  sub.unsubscribe();
  assert.equal(onT.subscriptions.length, 0);
  set.dispose();
});

test("failing probes for a better route leave the working one alone", async () => {
  const { world, set, clock } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(A, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  const first = world.clients.length;
  await clock.advance(5 * 60_000 + 1);
  assert.ok(world.probes.filter((u) => u.startsWith(T)).length >= 2, "the tailnet was probed again on the 5 minute tick");
  assert.equal(world.clients.length, first);
  assert.equal(set.connection("b").status, "online");
  set.dispose();
});

test("a connection that stays down fails over to the next route after the grace period", async () => {
  const { world, set, clock } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  const host = world.host(T, "b");
  world.host(A, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").route.url, T);
  const onT = world.clients.at(-1).client;
  host.online = false;
  onT.setStatus("reconnecting", "Connection interrupted");
  // Settling: the machine still reads live and shows nothing, but its calls already fail.
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("b").phase, "settling");
  await assert.rejects(() => set.clientFor("b").call("threads.list", {}), OfflineError);
  await clock.advance(4_000);
  // Past the grace it reads reconnecting, not offline, and actions know it cannot be reached.
  assert.equal(set.connection("b").status, "reconnecting");
  assert.equal(set.connection("b").phase, "reconnecting");
  assert.equal(set.merged().machines.find((m) => m.machineId === "b").offline, false, "the last lists stay");
  assert.throws(() => set.clientFor("b"), OfflineError);
  await clock.advance(3_000);
  assert.equal(set.connection("b").route?.url, undefined, "still inside the failover grace period");
  await clock.advance(2_000);
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("b").route.url, A);
  assert.equal(onT.closed, true);
  set.dispose();
});

test("a drop settles, then reconnects, then reads offline after the window; a failure is immediate", async () => {
  const { world, set, clock } = setup({
    records: [rec("b", [tailnet(T)], { signingKey: "key-b", name: "SatyaMas" })],
    credentials: { b: "tok-b" },
  });
  const host = world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "online");
  const client = world.clients.at(-1).client;

  // Shorter than the grace: settling, still live everywhere, calls fail fast naming the machine,
  // and the reopen clears the grace so no late offline lands.
  client.setStatus("reconnecting", "Connection interrupted");
  await clock.advance(2_000);
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("b").phase, "settling");
  assert.equal(set.merged().machines.find((m) => m.machineId === "b").offline, false);
  await assert.rejects(() => set.clientFor("b").call("threads.list", {}), (error) => error instanceof OfflineError && /SatyaMas is offline/.test(error.message));
  client.setStatus("open");
  await clock.advance(5_000);
  assert.equal(set.connection("b").status, "online");

  // Past the grace: reconnecting, lists still last-known, and the throwing accessor names the
  // machine. Repeated reconnecting/connecting reports do not stretch the grace.
  host.online = false;
  client.setStatus("reconnecting", "Connection interrupted");
  await clock.advance(2_000);
  client.setStatus("connecting");
  client.setStatus("reconnecting", "Connection interrupted");
  await clock.advance(2_000);
  assert.equal(set.connection("b").status, "reconnecting");
  assert.equal(set.connection("b").phase, "reconnecting");
  assert.equal(set.merged().machines.find((m) => m.machineId === "b").offline, false, "lists keep their last data while reconnecting");
  assert.throws(() => set.clientFor("b"), (error) => error instanceof OfflineError && /SatyaMas is offline/.test(error.message));
  // Only the full window reads offline. (The failover attempt inside the window fails too; it
  // does not end the grace early.)
  await clock.advance(10_999);
  assert.equal(set.connection("b").phase, "reconnecting");
  await clock.advance(1);
  assert.equal(set.connection("b").status, "offline");
  assert.equal(set.connection("b").phase, "offline");
  assert.equal(set.merged().machines.find((m) => m.machineId === "b").offline, true);

  // Returning to the foreground restarts the grace for a machine that is not live.
  await set.foreground();
  assert.equal(set.connection("b").phase, "settling", "the suspended stretch does not count");
  assert.equal(set.merged().machines.find((m) => m.machineId === "b").offline, false);
  await clock.advance(4_000);
  assert.equal(set.connection("b").phase, "reconnecting");
  await clock.advance(11_000);
  assert.equal(set.connection("b").phase, "offline");

  // Back, then a failure: final at once, with no grace to wait out, and a resume does not hide it.
  host.online = true;
  await set.foreground();
  assert.equal(set.connection("b").status, "online");
  const back = world.clients.at(-1).client;
  host.online = false;
  back.setStatus("failed", "gone");
  assert.equal(set.connection("b").status, "offline");
  assert.equal(set.connection("b").phase, "final");
  await set.foreground();
  assert.equal(set.connection("b").status, "offline", "a final state shows at once however often the app resumes");
  assert.ok(!["settling", "reconnecting"].includes(set.connection("b").phase));
  set.dispose();
});

test("foreground gives every live machine the short resume check", async () => {
  const { world, set } = setup({
    records: [rec("b", [tailnet(T)], { signingKey: "key-b" }), rec("c", [tailnet("https://100.64.0.9:4173")], { signingKey: "key-c" })],
    credentials: { b: "tok-b", c: "tok-c" },
  });
  world.host(T, "b");
  world.host("https://100.64.0.9:4173", "c");
  world.lists("b", [], []);
  world.lists("c", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("c").status, "online");
  await set.foreground();
  for (const machineId of ["b", "c"]) {
    const client = world.clients.filter((entry) => entry.machineId === machineId).at(-1).client;
    assert.deepEqual(client.checks, ["resume"], `${machineId} gets the resume check, not the heartbeat bound`);
  }
  set.dispose();
});

test("a short foreground absence probes live machines without restarting a drop's grace", async () => {
  const { world, set, clock } = setup({
    records: [rec("b", [tailnet(T)], { signingKey: "key-b" }), rec("c", [tailnet("https://100.64.0.9:4173")], { signingKey: "key-c" })],
    credentials: { b: "tok-b", c: "tok-c" },
  });
  const hostB = world.host(T, "b");
  world.host("https://100.64.0.9:4173", "c");
  world.lists("b", [], []);
  world.lists("c", [], []);
  await set.ensureAll();
  // b drops and stays down past the reconnect window, so it reads offline.
  hostB.online = false;
  world.clients.filter((entry) => entry.machineId === "b").at(-1).client.setStatus("reconnecting", "Connection interrupted");
  await clock.advance(15_000);
  assert.equal(set.connection("b").phase, "offline");
  // A brief switch away and back only probes what is live: b keeps reading
  // offline instead of settling again, and c gets the short resume check.
  await set.foreground("probe");
  assert.equal(set.connection("b").phase, "offline", "a probe does not restart the grace");
  const clientC = world.clients.filter((entry) => entry.machineId === "c").at(-1).client;
  assert.deepEqual(clientC.checks, ["resume"]);
  // The full recheck after a long absence still restarts the grace.
  await set.foreground("full");
  assert.equal(set.connection("b").phase, "settling");
  set.dispose();
});

test("a machine that stays unreachable is retried with backoff and is back when it answers", async () => {
  const { world, set, clock } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "offline");
  const attempts = () => world.probes.length;
  const first = attempts();
  await clock.advance(2_000);
  assert.equal(attempts(), first + 1);
  await clock.advance(3_000);
  assert.equal(attempts(), first + 1, "next retry waits 4 s");
  world.host(T, "b");
  await clock.advance(1_000);
  assert.equal(set.connection("b").status, "online");
  set.dispose();
});

test("an offline machine keeps its cached lists, greyed with when it was last seen", async () => {
  const cacheText = JSON.stringify({
    v: 1,
    machines: [{ machineId: "b", savedAt: 1_000, projects: [project("p1", "x", "r1"), project("p2", "y", "r2")], threads: [thread("old", "p1", "2026-10-27T10:00:00Z")] }],
  });
  const { world, set } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" }), rec("c", [tailnet("https://100.64.0.9:4173")], { signingKey: "key-c" })],
    credentials: { a: "tok-a", b: "tok-b", c: "tok-c" },
    cacheText,
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.lists("a", [project("pa", "x", "r1")], [thread("ta", "pa", "2026-10-28T09:00:00Z")]);
  await set.ensureAll();
  const view = set.merged();
  const b = view.machines.find((m) => m.machineId === "b");
  assert.equal(b.offline, true);
  assert.equal(b.lastSeenAt, 1_000);
  assert.equal(b.status, "offline");
  // x is the same repository on a and b: one project, with b's cached copy flagged offline.
  const x = view.projects.find((p) => p.key === "root:r1");
  assert.deepEqual(x.instances.map((i) => [i.machineId, i.offline]), [["a", false], ["b", true]]);
  assert.ok(view.projects.find((p) => p.key === "root:r2"));
  const cached = view.threads.byKey.get("b\u0001old");
  assert.equal(cached.offline, true);
  assert.equal(cached.lastSeenAt, 1_000);
  assert.equal(view.threads.byKey.get("a\u0001ta").offline, false);
  assert.throws(() => set.clientFor("b"), (error) => error instanceof OfflineError && error.cached === true && error.machineId === "b");
  assert.throws(() => set.clientFor("c"), (error) => error instanceof OfflineError && error.cached === false);
  set.dispose();
});

test("when an offline machine comes back its fresh lists replace the cached ones", async () => {
  const cacheText = JSON.stringify({
    v: 1,
    machines: [{ machineId: "b", savedAt: 1_000, projects: [project("p1", "x", "r1")], threads: [thread("gone", "p1", "2026-10-27T10:00:00Z")] }],
  });
  const { world, set, clock, cache } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" }, cacheText });
  await set.ensureAll();
  assert.equal(set.merged().threads.all.length, 1);
  world.host(T, "b");
  world.lists("b", [project("p1", "x", "r1")], [thread("fresh", "p1", "2026-10-28T10:00:00Z")]);
  await set.networkChanged();
  await clock.flush();
  const view = set.merged();
  assert.deepEqual(view.threads.all.map((t) => [t.thread.id, t.offline]), [["fresh", false]]);
  assert.deepEqual(cache.get("b").threads.map((t) => t.id), ["fresh"]);
  assert.equal(cache.get("b").savedAt, clock.now());
  assert.equal(set.connection("b").lastSeenAt, clock.now());
  set.dispose();
});

test("a machine going offline keeps its last lists and cached copy", async () => {
  const { world, set, clock, cache } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  const host = world.host(T, "b");
  world.lists("b", [project("p1", "x", "r1")], [thread("t", "p1", "2026-10-28T10:00:00Z")]);
  await set.ensureAll();
  assert.equal(set.merged().threads.all[0].offline, false);
  host.online = false;
  world.clients.at(-1).client.setStatus("failed", "gone");
  await clock.flush();
  const view = set.merged();
  assert.equal(view.threads.all[0].offline, true);
  assert.equal(view.threads.all[0].lastSeenAt, clock.now());
  assert.ok(cache.get("b"));
  set.dispose();
});

test("a paused machine is not talked to and is listed from its cache", async () => {
  const cacheText = JSON.stringify({ v: 1, machines: [{ machineId: "b", savedAt: 5, projects: [project("p1", "x", "r1")], threads: [] }] });
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b", paused: true })], credentials: { b: "tok-b" }, cacheText });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "paused");
  assert.equal(world.probes.length, 0);
  assert.equal(set.merged().projects.length, 1);
  assert.equal(set.merged().machines[0].offline, true);
  await set.setPaused("b", false);
  assert.equal(set.connection("b").status, "online");
  assert.equal(world.probes.length, 1);
  set.dispose();
});

test("handleFor keeps subscriptions made before the machine is up", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.load?.();
  const handle = set.handleFor("b");
  const seen = [];
  handle.subscribeEvents({}, (event) => seen.push(event.seq));
  await assert.rejects(handle.call("daemon.info", {}), OfflineError);
  await set.ensureAll();
  const live = world.clients.at(-1).client;
  assert.equal(live.subscriptions.length, 1);
  live.emit(1);
  assert.deepEqual(seen, [1]);
  assert.equal(await handle.call("projects.list", {}).then((r) => r.projects.length), 0);
  set.dispose();
});

test("thread and project owners are looked up by machine, even when ids collide", async () => {
  const { world, set } = setup({
    records: [rec("mac", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-mac" }), rec("pc", [tailnet(T)], { signingKey: "key-pc" })],
    credentials: { mac: "t1", pc: "t2" },
    localMachineId: "mac",
  });
  world.host("https://100.64.0.1:4173", "mac");
  world.host(T, "pc");
  world.lists("mac", [project("p", "x", "r1")], [thread("shared", "p", "2026-10-28T10:00:00Z"), thread("only-mac", "p", "2026-10-28T10:00:00Z")]);
  world.lists("pc", [project("p", "x", "r1")], [thread("shared", "p", "2026-10-28T11:00:00Z"), thread("only-pc", "p", "2026-10-28T11:00:00Z")]);
  await set.ensureAll();
  assert.equal(set.machineOfThread("only-pc"), "pc");
  assert.equal(set.machineOfThread("only-mac"), "mac");
  assert.equal(set.machineOfThread("shared"), "mac", "ambiguous ids prefer the machine the user is at");
  assert.equal(set.machineOfThread("shared", "pc"), "pc", "a hint decides");
  assert.deepEqual(set.machinesOfThread("shared").sort(), ["mac", "pc"]);
  assert.equal(set.machineOfThread("nope"), undefined);
  assert.equal(set.machineOfProject("p", "pc"), "pc");

  const view = set.merged();
  assert.equal(view.showGlyphs, true);
  assert.deepEqual(view.machines.map((m) => [m.machineId, m.isLocal, m.showGlyph]), [["mac", true, false], ["pc", false, true]]);
  assert.equal(view.projects.length, 1, "one logical project for the same repository");
  assert.equal(view.threads.all.length, 4);
  assert.equal(set.merged(), view, "the view is reused until something changes");
  set.dispose();
});

test("a lone machine shows no glyphs", async () => {
  const { world, set } = setup({ records: [rec("mac", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-mac" })], credentials: { mac: "t1" }, localMachineId: "mac" });
  world.host("https://100.64.0.1:4173", "mac");
  world.lists("mac", [], []);
  await set.ensureAll();
  const view = set.merged();
  assert.equal(view.showGlyphs, false);
  assert.equal(view.machines[0].showGlyph, false);
  set.dispose();
});

test("ingest replaces a machine's lists with a read the app made and caches them", async () => {
  const { world, set, cache } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  let changes = 0;
  const off = set.onChange(() => changes++);
  set.ingest("b", { threads: [thread("t", "p", "2026-10-28T10:00:00Z")] });
  assert.equal(set.merged().threads.all.length, 1);
  assert.equal(cache.get("b").threads.length, 1);
  assert.ok(changes > 0);
  off();
  set.ingest("b", { threads: [] });
  assert.equal(set.merged().threads.all.length, 0);
  set.dispose();
});

test("patchThread and removeThread follow a machine's live events without another read", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  const running = { ...thread("t", "p", "2026-10-28T10:00:00Z"), status: "running", last_seq: 5 };
  set.ingest("b", { threads: [running] });
  const before = set.merged();
  assert.equal(set.patchThread("b", { ...running, status: "idle", last_seq: 8 }), true);
  assert.equal(set.merged().threads.byKey.get(scopedKey("b", "t")).thread.status, "idle");
  assert.notEqual(set.merged(), before);
  assert.equal(set.patchThread("b", { ...running, status: "running", last_seq: 6 }), false, "an older event changes nothing");
  assert.equal(set.merged().threads.byKey.get(scopedKey("b", "t")).thread.status, "idle");
  assert.equal(set.patchThread("b", { ...thread("n", "p", "2026-10-28T11:00:00Z"), last_seq: 1 }), true, "a new thread is listed");
  assert.equal(set.merged().threads.all.length, 2);
  assert.equal(set.patchThread("b", { ...running, status: "archived", last_seq: 9 }), true);
  assert.deepEqual(set.merged().threads.all.map((t) => t.thread.id), ["n"]);
  assert.equal(set.removeThread("b", "n"), true);
  assert.equal(set.removeThread("b", "n"), false);
  assert.equal(set.patchThread("nobody", running), false);
  set.dispose();
});

test("patchThread never lists a record thread, and removes one somehow listed", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  const record = { ...thread("rec", "p", "2026-10-28T10:00:00Z"), status: "running", last_seq: 5, inbound: { machine_id: "a", thread_id: "caller", title: "Parent on a" } };
  assert.equal(set.patchThread("b", record), false, "a record thread is never listed by a live event");
  assert.equal(set.merged().threads.all.length, 0);
  // Somehow listed (a stray read): the next live event takes the row back out.
  set.ingest("b", { threads: [record] });
  assert.equal(set.merged().threads.all.length, 1);
  assert.equal(set.patchThread("b", { ...record, last_seq: 6 }), true);
  assert.equal(set.merged().threads.all.length, 0, "the live event removed the record thread");
  set.dispose();
});

test("patchThread keeps the listed reply preview when a live update carries none", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  const listed = { ...thread("t", "p", "2026-10-28T10:00:00Z"), status: "idle", last_seq: 5, latest_reply_preview: "Fixed the parser" };
  set.ingest("b", { threads: [listed] });
  const row = () => set.merged().threads.byKey.get(scopedKey("b", "t")).thread;
  // An event thread carries no preview (absent, or null): the listed preview stays, the rest updates.
  assert.equal(set.patchThread("b", { ...thread("t", "p", "2026-10-28T10:05:00Z"), title: "Renamed", status: "running", last_seq: 6 }), true);
  assert.equal(row().title, "Renamed");
  assert.equal(row().latest_reply_preview, "Fixed the parser");
  assert.equal(set.patchThread("b", { ...row(), status: "idle", last_seq: 7, latest_reply_preview: null }), true);
  assert.equal(row().latest_reply_preview, "Fixed the parser");
  // An incoming preview always wins.
  assert.equal(set.patchThread("b", { ...row(), last_seq: 8, latest_reply_preview: "Shipped it" }), true);
  assert.equal(row().latest_reply_preview, "Shipped it");
  // A stale update changes nothing, preview included.
  assert.equal(set.patchThread("b", { ...row(), title: "Stale", last_seq: 7, latest_reply_preview: "Old news" }), false);
  assert.equal(row().title, "Renamed");
  assert.equal(row().latest_reply_preview, "Shipped it");
  // A brand-new row is added as it arrives, and an archived update still leaves the list.
  assert.equal(set.patchThread("b", { ...thread("n", "p", "2026-10-28T11:00:00Z"), last_seq: 1 }), true);
  assert.equal(set.merged().threads.byKey.get(scopedKey("b", "n")).thread.latest_reply_preview, undefined);
  assert.equal(set.patchThread("b", { ...row(), status: "archived", last_seq: 9, latest_reply_preview: null }), true);
  assert.deepEqual(set.merged().threads.all.map((t) => t.thread.id), ["n"]);
  set.dispose();
});

test("adding and removing a machine updates the store, credentials and cache", async () => {
  const { world, set, store, creds, cache } = setup();
  world.host(T, "b");
  world.lists("b", [project("p", "x", "r1")], []);
  const connection = await set.addMachine({ machineId: "b", name: "satyamas", routes: [tailnet(T)], signingKey: "key-b" }, "tok-b");
  assert.equal(connection.status, "online");
  assert.equal(creds.tokens.get("b"), "tok-b");
  await set.flush();
  assert.equal(store.records[0].name, "satyamas");
  await set.refresh();
  assert.ok(cache.get("b"));
  await set.removeMachine("b");
  assert.equal(creds.tokens.has("b"), false);
  assert.equal(cache.get("b"), undefined);
  await set.flush();
  assert.deepEqual(store.records, []);
  assert.deepEqual(set.connections(), []);
  set.dispose();
});

test("dispose closes every connection and stops the timers", async () => {
  const { world, set, clock } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  set.dispose();
  assert.equal(world.clients.at(-1).client.closed, true);
  await clock.advance(10 * 60_000);
  assert.equal(clock.pending(), 0);
});

test("lists held in memory are bounded to the newest threads per machine", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" }, maxThreadsPerMachine: 5 });
  world.host(T, "b");
  const many = Array.from({ length: 20 }, (_, i) => thread(`t${i}`, "p", new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString()));
  world.lists("b", [project("p", "x", "r1")], many);
  await set.ensureAll();
  assert.deepEqual(set.merged().threads.all.map((t) => t.thread.id), ["t19", "t18", "t17", "t16", "t15"]);
  set.dispose();
});

test("a connection that fails leaves online at once, before the retry finishes", async () => {
  const { world, set, clock } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  const host = world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  host.online = false;
  world.clients.at(-1).client.setStatus("failed", "Access was revoked");
  assert.equal(set.connection("b").status, "offline");
  assert.throws(() => set.clientFor("b"), OfflineError);
  await clock.flush();
  set.dispose();
});

// ---- device blockers found on the iPad (ADE-99) ----

function bareSetup({ records, credentials, transport, localMachineId }) {
  const clock = manualClock();
  const world = fakeWorld(clock);
  const set = new MachineSet({
    store: memoryStore(records),
    credentials: memoryCredentials(credentials),
    deviceId: "phone-1",
    verifyProof,
    transport: transport(world),
    clock,
    cache: new MachineCache(memoryCacheStorage()),
    ...(localMachineId ? { localMachineId } : {}),
  });
  return { clock, world, set };
}

test("without Web Crypto the default nonce fails loudly on the row, and a supplied random source connects", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, "crypto", original));
  assert.equal(globalThis.crypto, undefined, "Hermes: no globalThis.crypto");
  assert.throws(() => randomNonce(), /no secure random source/);

  const records = [rec("b", [tailnet(T)], { signingKey: "key-b" })];
  // The default transport nonce (Web Crypto) throws: the machine is offline with the reason, not silently.
  const broken = bareSetup({ records, credentials: { b: "tok-b" }, transport: ({ nonce, ...rest }) => rest });
  broken.world.host(T, "b");
  broken.world.lists("b", [], []);
  await broken.set.ensureAll();
  const offline = broken.set.connection("b");
  assert.equal(offline.status, "offline");
  assert.match(offline.error?.message ?? "", /Unable to connect to b: This runtime has no secure random source/);
  broken.set.dispose();

  // The phone's own random source (expo-crypto in the app) makes the nonce, and the machine connects.
  let filled = 0;
  const fill = (bytes) => { filled++; for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + filled) & 255; };
  const working = bareSetup({ records, credentials: { b: "tok-b" }, transport: (world) => ({ ...world.transport, nonce: () => randomNonce(fill) }) });
  working.world.host(T, "b");
  working.world.lists("b", [], []);
  await working.set.ensureAll();
  assert.equal(working.set.connection("b").status, "online");
  assert.ok(filled > 0);
  assert.match(randomNonce(fill), /^[A-Za-z0-9_-]{43}$/);
  working.set.dispose();
});

test("a dead local machine does not hide the network: a live saved computer that speaks it is asked, and adds but never removes", async () => {
  const C = "https://100.64.0.3:4173";
  const { world, set } = bareSetup({
    records: [
      rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }),
      rec("c", [advertised(C)], { member: false }),
      rec("x", [], { signingKey: "key-x" }),
    ],
    credentials: { a: "tok-a", c: "tok-c" },
    transport: (w) => w.transport,
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a", { online: false });
  world.host(C, "c");
  world.host(T, "b");
  world.lists("c", [], []);
  world.lists("b", [], []);
  world.on("c", "network.status", () => ({ enabled: true, self_machine: card("c"), members: [card("c"), card("b", { name: "satyamas" })] }));
  world.on("c", "network.routes", ({ machine_id }) => ({ routes: machine_id === "b" ? [tailnet(T)] : [] }));
  world.on("c", "network.client_grant", () => ({ token: "tok-b", scopes: [], routes: [tailnet(T)], signing_key: "key-b" }));
  await set.ensureAll();
  await set.flush();
  assert.equal(set.connection("a").status, "offline", "the local machine is down");
  assert.equal(set.connection("c").record.member, true, "the computer that answered is now known as a member");
  const b = set.connection("b");
  assert.ok(b, "the rest of the network appears");
  assert.equal(b.record.name, "satyamas");
  assert.equal(b.status, "online");
  assert.ok(set.connection("x"), "a member the answering computer does not list is not forgotten on its word");
  set.dispose();
});

// ADE-121: a machine that came back while this app had it offline. The daemon the user is at tells clients with
// `network.changed`; the set dials the member at once (not after its backoff) and reads its lists again.
test("a member the daemon reports online again is dialed at once and its lists are read fresh", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  const b = world.host(T, "b", { online: false });
  world.lists("a", [], []);
  world.lists("b", [project("p", "x", "r1")], [thread("child-a", "p", "2026-10-28T10:00:00Z", { status: "running" })]);
  let members = [card("a"), card("b", { status: "offline" })];
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members }));
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  await set.ensureAll();
  assert.equal(set.connection("b").status, "offline");
  // Several failed attempts: the next one is minutes away.
  for (let i = 0; i < 6; i++) await clock.advance(70_000);
  assert.equal(set.connection("b").status, "offline");

  // b comes back with a new child; its old one finished. The daemon says so; nothing else happens on its own.
  b.online = true;
  world.lists("b", [project("p", "x", "r1")], [
    thread("child-b", "p", "2026-10-28T11:00:00Z", { status: "running" }),
    thread("child-a", "p", "2026-10-28T10:30:00Z", { status: "idle" }),
  ]);
  members = [card("a"), card("b")];
  const a = world.clients.find((c) => c.machineId === "a").client;
  a.notify("network.changed", { enabled: true, self_machine: card("a"), members });
  await clock.advance(400);
  assert.equal(set.connection("b").status, "online");
  const listed = set.merged().threads.all.filter((t) => t.machineId === "b").map((t) => [t.thread.id, t.thread.status]);
  assert.deepEqual(listed.sort(), [["child-a", "idle"], ["child-b", "running"]]);
  set.dispose();
});

test("a connect attempt that hangs is abandoned for a fresh one instead of keeping the machine offline", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  const members = [card("a"), card("b")];
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members }));
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  // The first identity check of b never answers (a probe whose timeout was lost).
  const probe = set.transport.probe;
  let hung = false;
  set.transport.probe = (url, options) => {
    if (!hung && url.startsWith(T)) { hung = true; return new Promise(() => {}); }
    return probe(url, options);
  };
  const first = set.ensureAll();
  await clock.advance(1_000);
  assert.notEqual(set.connection("b").status, "online");
  // A sync later on (a `network.changed`) asks again: the old attempt is still pending, but stale.
  await clock.advance(130_000);
  await set.syncMembers();
  await clock.advance(100);
  assert.equal(set.connection("b").status, "online");
  void first;
  set.dispose();
});

// A member the daemon reaches and this device cannot (a phone off the tailnet) is reported online at every sync. Only
// the daemon seeing it come back (offline before, online now) dials it out of its backoff; otherwise it settles at
// the online wait (two minutes, ADE-124) instead of a full route search every 30 s.
test("a member the daemon reports online all along but this device cannot reach keeps its backoff", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b", { online: false });
  world.lists("a", [], []);
  const members = [card("a"), card("b")];
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members }));
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  await set.ensureAll();
  const a = world.clients.find((c) => c.machineId === "a").client;
  // Ten minutes of the daemon saying the network changed (other members come and go) every 30 s.
  for (let i = 0; i < 20; i++) {
    a.notify("network.changed", { enabled: true, self_machine: card("a"), members });
    await clock.advance(30_000);
  }
  const before = probesTo(world, T).length;
  for (let i = 0; i < 20; i++) {
    a.notify("network.changed", { enabled: true, self_machine: card("a"), members });
    await clock.advance(30_000);
  }
  assert.equal(set.connection("b").status, "offline");
  // Settled at the 120 s wait for a member the daemon reports online: about five attempts in the second ten minutes,
  // never one per sync (twenty).
  const tries = probesTo(world, T).length - before;
  assert.ok(tries >= 4 && tries <= 6, `${tries} probes in ten minutes`);

  // The daemon loses it and sees it again: dialed at once.
  members[1] = card("b", { status: "offline" });
  a.notify("network.changed", { enabled: true, self_machine: card("a"), members });
  await clock.advance(1_000);
  const lost = probesTo(world, T).length;
  members[1] = card("b");
  a.notify("network.changed", { enabled: true, self_machine: card("a"), members });
  await clock.advance(1_000);
  assert.ok(probesTo(world, T).length > lost, "a member that came back is dialed out of its backoff");
  set.dispose();
});

// `network.changed` carries the whole status: the sync it starts does not ask the daemon for it again.
test("a sync started by network.changed uses the status it carried", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  let reads = 0;
  world.on("a", "network.status", () => { reads++; return { enabled: true, self_machine: card("a"), members: [card("a"), card("b")] }; });
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  await set.ensureAll();
  const before = reads;
  const a = world.clients.find((c) => c.machineId === "a").client;
  a.notify("network.changed", { enabled: true, self_machine: card("a"), members: [card("a"), card("b", { name: "renamed" })] });
  await clock.advance(400);
  assert.equal(reads, before, "no network.status read");
  assert.equal(set.connection("b").record.name, "renamed");
  // An older daemon's empty payload still reads the status.
  a.notify("network.changed", {});
  await clock.advance(400);
  assert.equal(reads, before + 1);
  set.dispose();
});

// ---- ADE-124: a member the daemon reports online and this app cannot reach yet ----

test("every saved member is dialed at launch, before the daemon's first answer", async () => {
  const { world, set } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  world.on("a", "network.status", () => { throw new Error("not ready yet"); });
  await set.ensureAll();
  assert.equal(set.connection("b").status, "online");
  assert.ok(probesTo(world, T).length >= 1);
  set.dispose();
});

test("a failed member the daemon reports online is retried within two minutes, and connects when it answers", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  const b = world.host(T, "b", { online: false });
  world.lists("a", [], []);
  world.lists("b", [], []);
  let ready = false;
  const status = () => ({ enabled: true, self_machine: card("a"), members: [card("a"), card("b")] });
  world.on("a", "network.status", () => { if (!ready) throw new Error("not ready yet"); return status(); });
  world.on("a", "network.routes", () => ({ routes: [tailnet(T)] }));
  await set.ensureAll();
  // Twenty minutes before the daemon answers: b's wait has grown to five minutes.
  for (let i = 0; i < 20; i++) await clock.advance(60_000);
  assert.equal(set.connection("b").status, "offline");
  // The daemon now says b is online (it never said otherwise, so this is not "came back"): the next attempt moves up.
  ready = true;
  await set.syncMembers();
  b.online = true;
  await clock.advance(121_000);
  assert.equal(set.connection("b").status, "online");
  set.dispose();
});

test("reach dials a machine out of its backoff and resolves once it is connected", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  const b = world.host(T, "b", { online: false });
  world.lists("a", [], []);
  world.lists("b", [], []);
  await set.ensureAll();
  for (let i = 0; i < 10; i++) await clock.advance(60_000);
  assert.throws(() => set.clientFor("b"), OfflineError);
  b.online = true;
  assert.equal(await set.reach("b"), true);
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.clientFor("b"), set.handleFor("b"));
  // Already connected: at once, with nothing dialed.
  const before = world.clients.length;
  assert.equal(await set.reach("b"), true);
  assert.equal(world.clients.length, before);
  set.dispose();
});

test("reach resolves false while the machine stays unreachable, and a paused one is never dialed", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" }), rec("c", [tailnet("https://100.64.0.3:4173")], { signingKey: "key-c", paused: true })],
    credentials: { a: "tok-a", b: "tok-b", c: "tok-c" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b", { online: false });
  world.lists("a", [], []);
  await set.ensureAll();
  const before = probesTo(world, T).length;
  const reached = set.reach("b", 5_000);
  await clock.advance(5_000);
  assert.equal(await reached, false);
  assert.ok(probesTo(world, T).length > before, "dialed out of its backoff");
  assert.equal(clock.pending() > 0, true, "its retry is scheduled again");
  const probes = world.probes.length;
  assert.equal(await set.reach("c"), false);
  assert.equal(world.probes.length, probes);
  set.dispose();
});

test("a cold client gets an offline member's dated lists from an online member", async () => {
  const { world, set } = setup({ records: [rec('a', [tailnet(A)]), rec('b', [tailnet(T)])], credentials: { a: 'a', b: 'b' } });
  world.host(A, 'a'); world.host(T, 'b', { online: false });
  world.lists('a', [], []);
  world.on('a', 'network.cached_lists', () => ({ snapshot: { machine_id: 'b', fetched_at: '2026-10-01T00:00:00Z', stale: true,
    projects: [project('p', 'Offline', 'root')], threads: [thread('t', 'p', '2026-10-01T00:00:00Z')] } }));
  await set.ensureAll(); await set.refresh();
  assert.equal(set.connection('b').status, 'offline');
  assert.throws(() => set.clientFor('b'), OfflineError);
  assert.ok(set.merged().threads.all.some(row => row.machineId === 'b'));
  set.dispose();
});

test("offline notes remain readable and edits queue against the cached owner version", async () => {
  const { ItemCache } = await import('../src/itemCache.ts');
  const { world, set } = setup({ operationId: () => '00000000-0000-4000-8000-000000000001', itemCache: new ItemCache(), records: [rec('a', [tailnet(A)]), rec('b', [tailnet(T)])], credentials: { a: 'a', b: 'b' } });
  world.host(A, 'a'); world.host(T, 'b'); world.lists('a', [], []); world.lists('b', [], []);
  let note = { id: 'n', revision: 4, body: 'owner', updated_at: '2026-10-01T00:00:00Z' };
  world.on('b', 'notes.get', () => ({ note }));
  world.on('b', 'notes.update', params => (note = { ...note, ...params, revision: 5 }));
  let queued;
  world.on('a', 'outbox.enqueue', params => { queued = params; return { operation_id: params.operation.operation_id }; });
  await set.ensureAll();
  await set.handleFor('b').call('notes.get', { id: 'n' });
  await set.handleFor('b').call('notes.update', { id: 'n', expected_revision: 4, body: 'Saved online' });
  await set.setPaused('b', true);
  assert.deepEqual(await set.handleFor('b').call('notes.get', { id: 'n' }), { note });
  const result = await set.handleFor('b').call('notes.update', { id: 'n', expected_revision: 5, body: 'pending' });
  assert.equal(result.body, 'pending');
  assert.equal(result.pending_operation_id, '00000000-0000-4000-8000-000000000001');
  assert.equal(queued.target, 'b');
  assert.equal(queued.operation.kind, 'item_edit');
  assert.equal(queued.operation.payload.expected_updated_at, note.updated_at);
  assert.equal((await set.handleFor('b').call('notes.get', { id: 'n' })).note.body, 'pending', 'latest queued draft survives navigation');
  for (const body of ['second', 'third']) {
    await set.handleFor('b').call('notes.update', { id: 'n', expected_revision: 5, body });
    assert.equal((await set.handleFor('b').call('notes.get', { id: 'n' })).note.body, body);
    assert.equal(queued.operation.payload.expected_updated_at, note.updated_at);
  }
  world.on('a', 'outbox.list', () => ({ items: [{ operation_id: result.pending_operation_id, state: 'delivered', result: { ...note, body: 'third', revision: 6 } }] }));
  const delivered = (await set.handleFor('b').call('notes.get', { id: 'n' })).note;
  assert.equal(delivered.body, 'third');
  assert.equal(delivered.revision, 6);
  assert.equal(delivered.pending_operation_id, undefined);
  await set.removeMachine('b');
  set.dispose();
});

test("clearCaches invalidates cached offline MachineConnection views and notifies subscribers", async () => {
  const cached = JSON.stringify({
    v: 1,
    machines: [{ machineId: "b", savedAt: 1000, projects: [project("p1", "one", "r1")], threads: [thread("t1", "p1", "2026-10-01T00:00:00Z")] }],
  });
  const { set, cache, storage } = setup({
    records: [rec("b", [tailnet(T)])],
    credentials: { b: "tok-b" },
    cacheText: cached,
  });
  await set.load();
  await cache.load();
  // Seed an offline connection view whose hasCache is backed only by MachineCache (slot.lists & lastSeenAt unset).
  const before = set.connection("b");
  assert.equal(before.hasCache, true);
  assert.equal(before.lastSeenAt, 1000);

  const events = [];
  const off = set.onChange((ev) => events.push(ev.type));
  await set.clearCaches();
  off();

  const after = set.connection("b");
  assert.equal(after.hasCache, false, "cached MachineConnection view must drop stale hasCache after clearCaches");
  assert.equal(after.lastSeenAt, undefined);
  assert.ok(events.includes("lists"), "subscribers must be notified when offline cached view changes");
  assert.deepEqual(JSON.parse(storage.read()), { v: 1, machines: [] });
  set.dispose();
});

test("an invalid proof disconnects without blocking the route, and a later healthy answer connects", async () => {
  const { world, set, store, clock } = setup({
    records: [rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  const host = world.host(T, "b", { badProof: true });
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "offline");
  assert.equal(set.connection("b").error.code, "identity_unproven");
  assert.equal(store.records[0].blockedRoutes, undefined, "unproven identity blocks nothing");
  assert.equal(world.clients.length, 0, "no credential was sent to the unproven address");
  host.badProof = false;
  await clock.advance(10_000);
  assert.equal(set.connection("b").status, "online", "the ordinary retry recovers once the proof is healthy");
  set.dispose();
});

test("confirmed revocation stops background attempts until a manual reconnect, other machines unaffected", async () => {
  const { world, set, clock, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  let mints = 0;
  let revoked = true;
  world.on("a", "network.client_grant", () => {
    mints++;
    if (revoked) throw new Error("This device was revoked. Pair it again to connect.");
    return { token: "tok-b", scopes: [], routes: [] };
  });
  let routeReads = 0;
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members: [card("a"), card("b")] }));
  world.on("a", "network.routes", () => {
    routeReads++;
    return { routes: [tailnet(T)] };
  });
  await set.ensureAll();
  assert.equal(set.connection("a").status, "online");
  assert.equal(set.connection("b").status, "unpaired");
  const probesBefore = probesTo(world, T).length;
  const mintsBefore = mints;
  const routeReadsBefore = routeReads;
  await clock.advance(10 * 60_000);
  await set.networkChanged();
  await set.refresh();
  await set.syncMembers();
  assert.deepEqual(await set.alternateRoutes("b"), [], "no alternate address is offered for a revoked machine");
  await clock.advance(10 * 60_000);
  assert.equal(mints, mintsBefore, "background refresh and network changes make no new mint attempts");
  assert.equal(routeReads, routeReadsBefore, "background sync does not refresh a revoked machine's routes");
  assert.equal(probesTo(world, T).length, probesBefore, "background work does not knock on the revoked machine");
  assert.equal(set.connection("a").status, "online", "the other direction keeps working");
  // Reauthorized, then the user asks by hand: recovery is normal. `reach` alone never clears
  // a confirmed revocation, because automatic opens call it too; `retry` is the manual path.
  assert.equal(await set.reach("b"), false, "reach does not dial a machine whose access was confirmed revoked");
  revoked = false;
  await set.retry("b");
  assert.equal(set.connection("b").status, "online");
  assert.equal(creds.tokens.get("b"), "tok-b");
  set.dispose();
});

// A connected pair where b then revokes this device: the held subscription on b, the socket
// failure, the failover attempt and the member mint that confirms the revocation, end to end.
async function deauthorizedPair() {
  const ctx = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  const { world, set, clock } = ctx;
  world.host("https://100.64.0.1:4173", "a");
  const hostB = world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  const state = { mints: 0, routeReads: 0, revoked: true };
  world.on("a", "network.client_grant", () => {
    state.mints++;
    if (state.revoked) throw new Error("This device was revoked. Pair it again to connect.");
    return { token: "tok-b2", scopes: [], routes: [] };
  });
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members: [card("a"), card("b")] }));
  world.on("a", "network.routes", () => {
    state.routeReads++;
    return { routes: [tailnet(T)] };
  });
  await set.ensureAll();
  assert.equal(set.connection("b").status, "online");
  const eventsA = [];
  const eventsB = [];
  set.handleFor("a").subscribeEvents({}, (event) => eventsA.push(event.seq));
  const subB = set.handleFor("b").subscribeEvents({}, (event) => eventsB.push(event.seq));
  const innerB = world.clients.filter((c) => c.machineId === "b").at(-1).client;
  innerB.emit(1);
  assert.deepEqual(eventsB, [1]);
  // b withdraws access: its socket fails as revoked, failover tries the saved token once,
  // then asks a member to mint, and the member confirms the revocation.
  hostB.rejectToken = (token) => token !== "tok-b2";
  innerB.failure = "auth";
  innerB.setStatus("failed", "Access to this computer was revoked. Pair it again");
  await clock.flush();
  assert.equal(set.connection("b").status, "unpaired");
  assert.equal(state.mints, 1, "one mint attempt confirmed the revocation");
  const counts = () => ({
    mints: state.mints,
    routeReads: state.routeReads,
    probesB: probesTo(world, T).length,
    clientsB: world.clients.filter((c) => c.machineId === "b").length,
    subsB: world.clients.filter((c) => c.machineId === "b").reduce((sum, c) => sum + c.client.subscriptions.length, 0),
  });
  return { ...ctx, state, eventsA, eventsB, subB, counts };
}

test("a held subscription stops retrying once revocation is confirmed, and resumes on manual reconnect", async () => {
  const { world, set, clock, state, eventsB, subB, counts } = await deauthorizedPair();
  const before = counts();
  assert.equal(before.subsB, 0, "the subscription is held by the proxy, attached to no connection");
  // Every automatic path: timers, foreground, network change, refresh, member sync, an
  // automatic open reaching for the machine, and looking for alternate addresses.
  await clock.advance(20 * 60_000);
  await set.foreground();
  await set.networkChanged();
  await set.refresh();
  await set.syncMembers();
  assert.equal(await set.reach("b"), false, "an automatic open does not dial or clear the revocation");
  assert.deepEqual(await set.alternateRoutes("b"), []);
  await clock.advance(20 * 60_000);
  assert.deepEqual(counts(), before, "no new probes, clients, mints, route reads or subscription attempts");
  assert.deepEqual(eventsB, [1]);
  // Reauthorized, then the user reconnects by hand: the held subscription is re-issued on
  // the new connection from its cursor and events flow again.
  state.revoked = false;
  await set.retry("b");
  assert.equal(set.connection("b").status, "online");
  const innerB = world.clients.filter((c) => c.machineId === "b").at(-1).client;
  assert.equal(innerB.subscriptions.length, 1, "the held subscription moved to the new connection");
  assert.equal(innerB.subscriptions[0].params.after_seq, 1, "resumed from its cursor");
  innerB.emit(2);
  assert.deepEqual(eventsB, [1, 2]);
  assert.equal(subB.lastSeq, 2);
  set.dispose();
});

test("reverse-direction control keeps working while the other machine is deauthorized", async () => {
  const { world, set, clock, eventsA, counts } = await deauthorizedPair();
  const before = counts();
  await clock.advance(10 * 60_000);
  await set.foreground();
  await set.refresh();
  // The machine the user is at is untouched: still online, its subscription still delivers,
  // and calls on it still answer, while b stays deauthorized and unknocked.
  assert.equal(set.connection("a").status, "online");
  const innerA = world.clients.filter((c) => c.machineId === "a").at(-1).client;
  innerA.emit(7);
  assert.deepEqual(eventsA, [7], "the reverse direction subscription still delivers");
  assert.deepEqual(await set.handleFor("a").call("projects.list", {}), { projects: [] });
  assert.equal(set.connection("b").status, "unpaired");
  assert.deepEqual(counts(), before, "keeping the reverse direction alive never knocks on b");
  set.dispose();
});

test("an ordinary mint refusal is not revocation and keeps retrying", async () => {
  const { world, set, clock } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  let mints = 0;
  world.on("a", "network.client_grant", () => {
    mints++;
    if (mints === 1) throw new Error("b is not connected to this machine right now. Try again when it is online.");
    return { token: "tok-b", scopes: [], routes: [] };
  });
  await set.ensureAll();
  assert.equal(set.connection("b").status, "unpaired");
  await clock.advance(10 * 60_000);
  assert.ok(mints > 1, "an ordinary refusal retries in the background");
  assert.equal(set.connection("b").status, "online");
  set.dispose();
});

test("a paused machine gets no mirror recovery from other members until re-enabled", async () => {
  const { world, set } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b", paused: true })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  let mirrorReads = 0;
  world.on("a", "network.cached_lists", () => {
    mirrorReads++;
    return { snapshot: null };
  });
  await set.ensureAll();
  await set.refresh();
  assert.equal(mirrorReads, 0, "locally disabling a machine stops its background mirror refresh");
  assert.deepEqual(await set.alternateRoutes("b"), [], "no alternate address is offered for a paused machine");
  assert.equal(probesTo(world, T).length, 0, "a paused machine is not probed for alternate addresses");
  set.dispose();
});

test("a stale mint reply does not overwrite a newer grant", async () => {
  const { world, set, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  world.on("a", "network.client_grant", () => {
    // A reauthorization saved a newer token while this mint was in flight.
    creds.tokens.set("b", "newer");
    return { token: "stale", scopes: [], routes: [] };
  });
  await set.ensureAll();
  assert.equal(creds.tokens.get("b"), "newer");
  assert.equal(world.clients.find((c) => c.machineId === "b").token, "newer");
  assert.equal(set.connection("b").status, "online");
  set.dispose();
});

test("a stale mint refusal does not undo a newer grant", async () => {
  const { world, set, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T)], { signingKey: "key-b" })],
    credentials: { a: "tok-a" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  world.on("a", "network.client_grant", () => {
    // A reauthorization saved a newer token while this mint was in flight, so
    // its revocation answer describes the older trust state, not the newest.
    creds.tokens.set("b", "newer");
    throw new Error("This device was revoked. Pair it again to connect.");
  });
  await set.ensureAll();
  assert.equal(creds.tokens.get("b"), "newer");
  assert.equal(world.clients.find((c) => c.machineId === "b").token, "newer");
  assert.equal(set.connection("b").status, "online", "the stale refusal does not mark the machine deauthorized");
  set.dispose();
});

test("a better route probe that confirms revocation ends the working connection too", async () => {
  const { world, set, clock, creds } = setup({
    records: [rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }), rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(A, "b");
  world.lists("a", [], []);
  world.lists("b", [], []);
  let mints = 0;
  let revoked = true;
  world.on("a", "network.client_grant", () => {
    mints++;
    if (revoked) throw new Error("This device was revoked. Pair it again to connect.");
    return { token: "tok-b2", scopes: [], routes: [] };
  });
  world.on("a", "network.status", () => ({ enabled: true, self_machine: card("a"), members: [card("a"), card("b")] }));
  world.on("a", "network.routes", () => ({ routes: [tailnet(T), advertised(A)] }));
  await set.ensureAll();
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("b").route.url, A, "b is up on the advertised route");
  const onA = world.clients.filter((c) => c.machineId === "b").at(-1).client;
  // The tailnet route answers again, but access was withdrawn: it refuses the
  // saved token and a member confirms the revocation. The advertised route
  // still answering does not keep the machine online or knocking.
  const hostT = world.host(T, "b");
  hostT.rejectToken = (token) => token !== "tok-b2";
  await set.networkChanged();
  assert.equal(mints, 1, "one mint attempt confirmed the revocation");
  assert.equal(set.connection("b").status, "unpaired");
  assert.equal(onA.closed, true, "the working connection ends with the confirmed revocation");
  assert.equal(creds.tokens.has("b"), false, "the dead key is dropped");
  const probesBefore = probesTo(world, T).length;
  await clock.advance(20 * 60_000);
  await set.networkChanged();
  await set.refresh();
  await set.syncMembers();
  assert.equal(mints, 1, "background work makes no new mint attempts");
  assert.equal(probesTo(world, T).length, probesBefore, "background work does not knock on the revoked machine");
  assert.equal(set.connection("a").status, "online", "the other direction keeps working");
  // Reauthorized, then the user reconnects by hand: recovery is normal.
  revoked = false;
  await set.retry("b");
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("b").route.url, T);
  assert.equal(creds.tokens.get("b"), "tok-b2");
  set.dispose();
});

test("a confirmed archive updates the startup cache and stale snapshots cannot resurrect it (#909)", async () => {
  const { world, set, cache, storage } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  const active = { ...thread("t", "p", "2026-10-28T10:00:00Z"), status: "idle", last_seq: 5 };
  const child = { ...thread("c", "p", "2026-10-28T10:00:00Z"), status: "idle", last_seq: 3 };
  set.ingest("b", { threads: [active, child] });
  await cache.flush();
  assert.deepEqual(cache.get("b").threads.map((t) => t.id).sort(), ["c", "t"]);

  // The host confirms the archive (child archived with it): cache drops both now.
  assert.equal(set.confirmArchive("b", ["t", "c"]), true);
  await cache.flush();
  assert.deepEqual(cache.get("b").threads, []);
  assert.ok(!storage.text.includes('"id":"t"'), "the saved startup cache holds no archived thread");
  assert.deepEqual(set.merged().threads.all, []);

  // A snapshot read before the receipt lands late: folded under it, not resurrected.
  set.ingest("b", { threads: [active, child] });
  assert.deepEqual(set.merged().threads.all, [], "stale pre-read snapshot stays archived");
  assert.deepEqual(cache.get("b").threads, []);

  // A stale live update at the pre-archive seq changes nothing either.
  assert.equal(set.patchThread("b", { ...active, status: "running", last_seq: 5 }), false);
  assert.deepEqual(set.merged().threads.all, []);

  // Restore receipt: back in the list and the cache at once.
  const restored = { ...active, status: "idle", last_seq: 9 };
  assert.equal(set.confirmRestore("b", restored), true);
  await cache.flush();
  assert.deepEqual(cache.get("b").threads.map((t) => t.id), ["t"]);
  assert.ok(storage.text.includes('"id":"t"'));

  // A stale snapshot missing the restored thread cannot drop it again.
  set.ingest("b", { threads: [] });
  assert.deepEqual(set.merged().threads.all.map((t) => t.thread.id), ["t"]);
  assert.deepEqual(cache.get("b").threads.map((t) => t.id), ["t"]);

  // A read that started after the receipts is the truth and clears them:
  // archived again elsewhere, the next post-receipt read leaves it out.
  set.ingest("b", { threads: [] }, { readGen: 99 });
  assert.deepEqual(set.merged().threads.all, []);
  set.dispose();
});

test("thread_archived removes the cached row, and a newer restore event puts it back (#909)", async () => {
  const { world, set, cache } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  world.lists("b", [], []);
  await set.ensureAll();
  const active = { ...thread("t", "p", "2026-10-28T10:00:00Z"), status: "idle", last_seq: 5 };
  set.ingest("b", { threads: [active] });
  await cache.flush();
  assert.equal(set.removeThread("b", "t", { seq: 8 }), true, "host notification");
  await cache.flush();
  assert.deepEqual(cache.get("b").threads, [], "cache updated on notification, not the next read");
  assert.equal(set.removeThread("b", "t", { seq: 8 }), false, "a repeat changes nothing");

  assert.equal(set.patchThread("b", { ...active, status: "idle", last_seq: 11 }), true, "restore event past the archive");
  await cache.flush();
  assert.deepEqual(cache.get("b").threads.map((t) => t.id), ["t"], "restore receipt updates the cache the same way");
  set.dispose();
});

test("a version refusal pauses background sync until the bounded fallback, manual refresh still attempts", async () => {
  const { world, set, clock } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  const host = world.host(T, "b", { failure: "version" });
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "offline");
  assert.equal(set.connection("b").error.code, "version_mismatch");
  const clients = world.clients.length;
  const probes = probesTo(world, T).length;
  await clock.advance(10 * 60_000);
  await set.networkChanged();
  await set.foreground();
  await set.refresh();
  assert.equal(await set.reach("b"), false, "an automatic open does not dial or clear the pause");
  assert.equal(world.clients.length, clients, "no background attempt while paused");
  assert.equal(probesTo(world, T).length, probes, "no background probe while paused");
  // Manual refresh attempts now, and the fresh refusal pauses it again.
  await set.refresh("b", { manual: true });
  assert.equal(world.clients.length, clients + 1, "manual refresh attempts during the pause");
  await clock.advance(10 * 60_000);
  assert.equal(world.clients.length, clients + 1, "the manual refusal re-paused background sync");
  // The machine gets updated: the bounded fallback recovers it on its own.
  host.failure = undefined;
  await clock.advance(6 * 60_000);
  assert.equal(set.connection("b").status, "online", "the fallback attempt reconnects a fixed machine");
  set.dispose();
});

test("a channel refusal pauses like a version refusal, not like a revoked token", async () => {
  const { world, set, clock, creds } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b", { failure: "refused" });
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").error.code, "channel_refused");
  assert.equal(creds.tokens.get("b"), "tok-b", "the token is kept: the channel was refused, not the credential");
  const clients = world.clients.length;
  await clock.advance(10 * 60_000);
  assert.equal(world.clients.length, clients);
  await set.retry("b");
  assert.equal(world.clients.length, clients + 1, "explicit retry attempts during the pause");
  set.dispose();
});

test("one permanent route and one unreachable route keep the ordinary backoff", async () => {
  const { world, set, clock } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(T, "b", { answerAs: { machineId: "x", key: "key-x" } });
  const advertisedHost = world.host(A, "b", { online: false });
  world.lists("b", [], []);
  await set.ensureAll();
  assert.equal(set.connection("b").status, "offline");
  advertisedHost.online = true;
  await clock.advance(10_000);
  assert.equal(set.connection("b").status, "online", "a recoverable route is not paused by a permanent sibling");
  set.dispose();
});

test("every address answering as someone else pauses background probes", async () => {
  const { world, set, clock } = setup({
    records: [rec("b", [tailnet(T), advertised(A)], { signingKey: "key-b" })],
    credentials: { b: "tok-b" },
  });
  world.host(T, "b", { answerAs: { machineId: "x", key: "key-x" } });
  world.host(A, "b", { answerAs: { machineId: "y", key: "key-y" } });
  await set.ensureAll();
  assert.equal(set.connection("b").error.code, "identity_mismatch");
  const probes = world.probes.length;
  await clock.advance(10 * 60_000);
  await set.networkChanged();
  await set.refresh();
  assert.equal(world.probes.length, probes, "no background identity probes while paused");
  assert.equal(world.clients.length, 0, "no credential was sent");
  set.dispose();
});

test("a list read refused as a version problem pauses background refresh, manual success clears it", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b");
  let listCalls = 0;
  let refused = true;
  world.on("b", "projects.list", () => ({ projects: [] }));
  world.on("b", "threads.list", () => {
    listCalls++;
    if (refused) throw Object.assign(new Error("method not found: threads.list"), { code: -32601 });
    return { threads: [] };
  });
  await set.ensureAll();
  assert.equal(set.connection("b").status, "online");
  assert.equal(set.connection("b").error.code, "version_mismatch");
  const calls = listCalls;
  await set.refresh();
  await set.refresh("b");
  assert.equal(listCalls, calls, "background and delayed refreshes pause behind the same state");
  await set.refresh("b", { manual: true });
  assert.equal(listCalls, calls + 1, "manual refresh attempts during the pause");
  refused = false;
  await set.refresh("b", { manual: true });
  assert.equal(listCalls, calls + 2);
  await set.refresh();
  assert.equal(listCalls, calls + 3, "manual success cleared the pause for background refresh");
  set.dispose();
});

test("a late failure from before a resume does not re-pause", async () => {
  const { world, set } = setup({ records: [rec("b", [tailnet(T)], { signingKey: "key-b" })], credentials: { b: "tok-b" } });
  world.host(T, "b", { failure: "version" });
  world.lists("b", [], []);
  await set.ensureAll();
  const slot = set["slots"].get("b");
  assert.ok(slot.refusal, "paused after the version refusal");
  const staleSeq = slot.refusalSeq;
  set["clearRefusal"](slot);
  set["pauseRefusal"](slot, "version_mismatch", staleSeq);
  assert.equal(slot.refusal, undefined, "the pre-resume failure is ignored");
  set.dispose();
});

test("a refusing machine is not asked to help other machines in the background", async () => {
  const { world, set, clock, creds } = setup({
    records: [
      rec("b", [tailnet(T)], { signingKey: "key-b" }),
      rec("c", []),
      rec("d", []),
    ],
    credentials: { b: "tok-b", c: "tok-c" },
  });
  world.host(T, "b");
  world.on("b", "projects.list", () => ({ projects: [] }));
  world.on("b", "threads.list", () => {
    throw Object.assign(new Error("method not found: threads.list"), { code: -32601 });
  });
  let statusReads = 0;
  let cachedReads = 0;
  let grants = 0;
  world.on("b", "network.status", () => {
    statusReads++;
    return { enabled: true, self_machine: card("b"), members: [card("b"), card("c"), card("d")] };
  });
  world.on("b", "network.cached_lists", () => {
    cachedReads++;
    return {};
  });
  world.on("b", "network.client_grant", () => {
    grants++;
    return { token: "tok-d", scopes: [], routes: [] };
  });
  await set.ensureAll();
  assert.equal(set.connection("b").error.code, "version_mismatch");
  const before = { statusReads, cachedReads, grants };
  // Member sync, mirror recovery for c, and a token mint for d would all
  // normally ask the one live member, b. While b permanently refuses, none
  // of them may send it a background request.
  creds.tokens.delete("d");
  await clock.advance(61_000);
  await set.syncMembers();
  await set.refresh();
  await set.networkChanged();
  assert.deepEqual({ statusReads, cachedReads, grants }, before);
  set.dispose();
});

test("manual refresh of a refusing machine may still read its mirror from a healthy member", async () => {
  const { world, set } = setup({
    records: [
      rec("a", [tailnet("https://100.64.0.1:4173")], { signingKey: "key-a" }),
      rec("b", [tailnet(T)], { signingKey: "key-b" }),
    ],
    credentials: { a: "tok-a", b: "tok-b" },
    localMachineId: "a",
  });
  world.host("https://100.64.0.1:4173", "a");
  world.host(T, "b", { failure: "version" });
  world.lists("a", [], []);
  world.lists("b", [], []);
  let cachedReads = 0;
  world.on("a", "network.cached_lists", () => {
    cachedReads++;
    return {
      snapshot: {
        machine_id: "b",
        fetched_at: "2026-10-28T09:00:00Z",
        stale: true,
        projects: [project("p", "x", "r1")],
        threads: [thread("t", "p", "2026-10-28T09:00:00Z")],
      },
    };
  });
  await set.ensureAll();
  assert.equal(set.connection("b").error.code, "version_mismatch");
  assert.equal(cachedReads, 0, "background mirror recovery pauses with the refusal");
  await set.refresh();
  assert.equal(cachedReads, 0);
  // By hand: the dial refuses again, then the mirror snapshot is read from a.
  // Nothing extra is sent to b, and the pause itself stays.
  await set.refresh("b", { manual: true });
  assert.equal(cachedReads, 1);
  assert.equal(set.merged().threads.all.length, 1);
  assert.equal(set.connection("b").error.code, "version_mismatch");
  set.dispose();
});
