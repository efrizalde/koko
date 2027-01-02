import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceAccess,
  connectionLabel,
  connectionRoute,
  limitDualLabel,
  limitFillPercent,
  limitLabel,
  limitPaceTickPercent,
  limitScreenReaderText,
  limitTone,
  normalizeLimitFillMode,
  permissionLabel,
  resetsLabel,
  shortAddress,
  staleLabel,
  processedTokens,
  usageCostFooter,
  usageTokenLabel,
} from "../src/features/settings/labels.ts";

test("permission modes read like the composer", () => {
  assert.equal(permissionLabel("supervised"), "Ask before acting");
  assert.equal(permissionLabel("full-access"), "Full access");
});

test("code-paired phones cannot manage access", () => {
  assert.deepEqual(deviceAccess(["orchestration_read", "orchestration_operate", "terminal_operate", "review_write"]), { read: false, writes: false });
  assert.deepEqual(deviceAccess(["access_read"]), { read: true, writes: false });
  assert.deepEqual(deviceAccess(["access_read", "access_write"]), { read: true, writes: true });
  assert.deepEqual(deviceAccess(undefined), { read: false, writes: false });
});

test("the route comes from the address", () => {
  assert.equal(connectionRoute("ws://100.101.2.3:4199/ws"), "Tailscale");
  assert.equal(connectionRoute("wss://mac.tail1234.ts.net/ws"), "Tailscale");
  assert.equal(connectionRoute("ws://192.168.1.4:4199/ws"), "Local network");
  assert.equal(connectionRoute("ws://my-mac.local:4199/ws"), "Local network");
  assert.equal(connectionRoute("ws://127.0.0.1:4199/ws"), "This computer");
  assert.equal(connectionRoute("ws://127.0.0.2:4199/ws"), "This computer");
  assert.equal(connectionRoute("ws://[fd7a:115c:a1e0::1]:4199/ws"), "Tailscale");
  assert.equal(connectionRoute("ws://[fd7a:115c:a1e1::1]:4199/ws"), "Local network");
  assert.equal(connectionRoute("ws://[fd00::1]:4199/ws"), "Local network");
  assert.equal(connectionRoute("ws://[fc00::1]:4199/ws"), "Local network");
  assert.equal(connectionRoute("ws://[fe80::1]:4199/ws"), "Local network");
  assert.equal(connectionRoute("ws://[febf::1]:4199/ws"), "Local network");
  assert.equal(connectionRoute("wss://koko.example.com/ws"), "Internet");
  // A public name that merely starts like an address range stays Internet.
  assert.equal(connectionRoute("wss://fd.example.com/ws"), "Internet");
  assert.equal(connectionRoute("wss://fe80.example.com/ws"), "Internet");
  assert.equal(connectionRoute("wss://127.example.com/ws"), "Internet");
  assert.equal(connectionRoute("wss://127.0.0.1.example.com/ws"), "Internet");
  assert.equal(shortAddress("ws://192.168.1.4:4199/ws"), "192.168.1.4:4199");
});

test("limit windows use plain words", () => {
  const session = { name: "five_hour", used_percent: 40, window_minutes: 300, resets_at: null };
  assert.equal(limitLabel({ ...session, window_minutes: 1440 }), "24h");
  assert.equal(limitLabel(session), "5h");
  assert.equal(limitLabel({ name: "monthlyCredits", used_percent: 1, window_minutes: null, resets_at: null }), "Monthly Credits");
  // Antigravity names the models a limit covers; the row keeps them.
  const covered = { name: "Claude and GPT models · 5-hour", used_percent: 0, window_minutes: 300, resets_at: null };
  assert.equal(limitLabel(covered), "Claude and GPT models · 5h");
  assert.equal(limitLabel({ ...covered, name: "Gemini Models · Weekly", window_minutes: 10080 }), "Gemini Models");
  assert.equal(limitTone(50), "accent");
  assert.equal(limitTone(80), "warning");
  assert.equal(limitTone(95), "negative");
});

test("fill direction flips the ring and its tick, never the tone or the words", () => {
  assert.equal(limitFillPercent(38, "used"), 38);
  assert.equal(limitFillPercent(38, "remaining"), 62);
  assert.equal(limitFillPercent(null, "used"), null);
  assert.equal(limitPaceTickPercent(60, "used"), 40);
  assert.equal(limitPaceTickPercent(60, "remaining"), 60);
  assert.equal(limitDualLabel(38), "38% used · 62% left");
  assert.equal(limitScreenReaderText(38), "38 percent used, 62 percent left");
  // Warning thresholds read the used share, so they trigger identically.
  for (const used of [40, 80, 95]) {
    assert.equal(limitTone(used), used >= 90 ? "negative" : used >= 75 ? "warning" : "accent");
    assert.notEqual(limitFillPercent(used, "used"), limitFillPercent(used, "remaining"));
  }
  // Mobile keeps its used-fill start until a choice is saved.
  assert.equal(normalizeLimitFillMode(null, "used"), "used");
  assert.equal(normalizeLimitFillMode("remaining", "used"), "remaining");
});

test("reset and stale copy", () => {
  const now = Date.UTC(2026, 9, 24, 12);
  assert.equal(resetsLabel(now / 1000 + 130 * 60, now), "Resets in 2h 10m");
  assert.equal(resetsLabel(now / 1000 + 25 * 3600, now), "Resets in 1d 1h");
  assert.equal(resetsLabel(null, now), null);
  assert.equal(resetsLabel(null, now, "Dec 19, 3:10am (Asia/Jakarta)"), "Resets Dec 19, 3:10am (Asia/Jakarta)");
  assert.equal(resetsLabel(now / 1000 + 130 * 60, now, "ignored"), "Resets in 2h 10m");
  assert.equal(resetsLabel(Number.NaN, now), null);
  assert.equal(resetsLabel(Number.POSITIVE_INFINITY, now, "tomorrow"), "Resets tomorrow");
  assert.equal(resetsLabel(Number.NEGATIVE_INFINITY, now), null);
  assert.equal(staleLabel(undefined), null);
  assert.ok(staleLabel("login_refresh")?.includes("Sign in"));
  assert.equal(
    staleLabel("signed_out", { agent: "Antigravity", computer: "Studio Mac" }),
    "Sign in to Antigravity on Studio Mac to update limits.",
  );
  assert.equal(staleLabel("signed_out", { agent: "Antigravity" }), "Sign in to Antigravity on your computer to update limits.");
});

test("the computer switcher and Settings name a connection the same way", () => {
  assert.equal(connectionLabel("open"), "Connected");
  assert.equal(connectionLabel("reconnecting"), "Reconnecting…");
  assert.equal(connectionLabel("failed"), "Can't connect");
  assert.equal(connectionLabel("idle"), "Disconnected");
  assert.equal(connectionLabel("something-new"), "Disconnected");
});

test("processed tokens include cache larger than fresh input, cache read apart", () => {
  const row = { usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 900, cache_write_tokens: 25 } };
  assert.equal(processedTokens(row.usage), 1075);
  assert.equal(usageTokenLabel(row), "1,075 processed tokens · 900 cache read");
});

test("subagent and other tokens count once, inside the totals", () => {
  const row = {
    usage: {
      input_tokens: 100, output_tokens: 50, cache_read_tokens: 200, cache_write_tokens: 10,
      other_input_tokens: 40, other_output_tokens: 20, other_cache_read_tokens: 80, other_cache_write_tokens: 5,
    },
  };
  assert.equal(processedTokens(row.usage), 360);
  assert.equal(usageTokenLabel(row), "360 processed tokens · 200 cache read");
  assert.equal(usageTokenLabel({ usage: { input_tokens: 1, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } }), "1 processed token");
});

test("cost footer names an API estimate, not the bill, and keeps no-price plain", () => {
  for (const total of [
    { unpriced: true, cost_usd: 0, cost_estimated: false },
    { unpriced: true, cost_usd: 3, cost_estimated: true },
    { unpriced: false, cost_usd: 3, cost_estimated: true },
    { unpriced: false, cost_usd: 3, cost_estimated: false },
  ]) {
    const footer = usageCostFooter(total);
    assert.match(footer, /API estimate/);
    assert.match(footer, /not your bill/);
    assert.doesNotMatch(footer, /—|--/);
  }
  assert.match(usageCostFooter({ unpriced: true, cost_usd: 3 }), /no price yet/);
});
