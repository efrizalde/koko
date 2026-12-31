import assert from "node:assert/strict";
import test from "node:test";
import { mcpCanCheck, mcpServerOrder, mcpStatusLine, mcpTransportLabel } from "../src/features/settings/toolsModel.ts";

const view = (name, status = { state: "not_running" }, server = {}) => ({
  server: { name, transport: { kind: "stdio", command: "npx", args: ["-y", "pkg"] }, ...server },
  status,
});

test("servers that need the person come first, then by name", () => {
  const rows = [
    view("zeta"),
    view("broken", { state: "failed", problem: "boom" }),
    view("alpha"),
    view("needs-key", { state: "unknown", missing_secrets: ["API_KEY"] }),
  ];
  assert.deepEqual(mcpServerOrder(rows).map((r) => r.server.name), ["needs-key", "broken", "alpha", "zeta"]);
});

test("transport label never shows credentials, arguments, or environment", () => {
  assert.equal(
    mcpTransportLabel({ name: "a", transport: { kind: "http", url: "https://user:pass@example.com:8443/mcp?token=secret" } }),
    "example.com:8443",
  );
  assert.equal(mcpTransportLabel({ name: "a", transport: { kind: "http", url: "not a url" } }), "Web address");
  assert.equal(
    mcpTransportLabel({ name: "a", transport: { kind: "stdio", command: "/usr/local/bin/my-server", args: ["--token", "secret"] } }),
    "Runs my-server",
  );
  assert.equal(mcpTransportLabel({ name: "a", transport: { kind: "stdio", command: "C:\\tools\\srv.exe" } }), "Runs srv.exe");
});

test("status line names the fix and where to do it", () => {
  assert.match(mcpStatusLine(view("a", { state: "unknown", missing_secrets: ["API_KEY"] }), true, "Studio Mac"), /Needs API_KEY\. Add it on Studio Mac\./);
  assert.match(
    mcpStatusLine(view("a", { state: "unknown", missing_variables: ["HOME_DIR", "CACHE"] }), true, "Studio Mac"),
    /environment variables HOME_DIR, CACHE/,
  );
  assert.equal(mcpStatusLine(view("a"), false, "Studio Mac"), "Off while MCP servers are off.");
  assert.equal(mcpStatusLine(view("a", { state: "off" }, { enabled: false }), true, "Studio Mac"), "Turned off.");
  assert.equal(mcpStatusLine(view("a", { state: "connected", tools: ["x", "y"] }), true, "Studio Mac"), "Running, 2 tools.");
  assert.equal(mcpStatusLine(view("a", { state: "failed", problem: "It exited." }), true, "Studio Mac"), "It exited.");
});

test("only an on server under an on gateway can be checked", () => {
  assert.equal(mcpCanCheck(view("a"), true), true);
  assert.equal(mcpCanCheck(view("a"), false), false);
  assert.equal(mcpCanCheck(view("a", { state: "off" }, { enabled: false }), true), false);
  assert.equal(mcpCanCheck(view("a", { state: "unknown", missing_secrets: ["K"] }), true), false);
  // A missing environment variable blocks the check the same way: it is set
  // on the machine first, so checking now could only fail the same way.
  assert.equal(mcpCanCheck(view("a", { state: "unknown", missing_variables: ["HOME_DIR"] }), true), false);
});
