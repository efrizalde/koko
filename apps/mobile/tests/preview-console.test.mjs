import assert from "node:assert/strict";
import test from "node:test";
import {
  appendPreviewConsole,
  emptyPreviewConsole,
  filterPreviewConsole,
  parsePreviewConsoleMessage,
  previewConsoleText,
  PREVIEW_CONSOLE_MAX_ENTRIES,
  PREVIEW_CONSOLE_SCRIPT,
} from "../src/state/previewConsole.ts";

const entry = (level, message, at = "") => ({ level, message, at, receivedAt: 0 });

test("the buffer is bounded and counts what it dropped", () => {
  let buffer = emptyPreviewConsole;
  for (let i = 0; i < PREVIEW_CONSOLE_MAX_ENTRIES + 5; i++)
    buffer = appendPreviewConsole(buffer, entry("log", `line ${i}`));
  assert.equal(buffer.entries.length, PREVIEW_CONSOLE_MAX_ENTRIES);
  assert.equal(buffer.dropped, 5);
  assert.equal(buffer.entries[0].message, "line 5");
});

test("filtering groups log, info, and debug under Log", () => {
  const entries = [entry("log", "a"), entry("info", "b"), entry("debug", "c"), entry("warn", "d"), entry("error", "e")];
  assert.equal(filterPreviewConsole(entries, "all").length, 5);
  assert.deepEqual(filterPreviewConsole(entries, "log").map((e) => e.message), ["a", "b", "c"]);
  assert.deepEqual(filterPreviewConsole(entries, "warn").map((e) => e.message), ["d"]);
  assert.deepEqual(filterPreviewConsole(entries, "error").map((e) => e.message), ["e"]);
});

test("copy text is plain, with time, level, message, source, and the dropped note", () => {
  const text = previewConsoleText([entry("error", "boom", "app.js:3")], 2);
  const lines = text.split("\n");
  assert.equal(lines[0], "2 earlier entries dropped");
  assert.match(lines[1], /^\d{2}:\d{2}:\d{2} error boom \(app\.js:3\)$/);
});

test("page messages are validated and bounded again", () => {
  const good = JSON.stringify({ kind: "koko-preview-console", level: "error", message: "boom", at: "app.js:3" });
  assert.deepEqual(parsePreviewConsoleMessage(good, 7), { level: "error", message: "boom", at: "app.js:3", receivedAt: 7 });
  const bad = [
    "not json",
    JSON.stringify({ kind: "other", level: "error", message: "boom", at: "" }),
    JSON.stringify({ kind: "koko-preview-console", level: "trace", message: "boom", at: "" }),
    JSON.stringify({ kind: "koko-preview-console", level: "log", message: "", at: "" }),
    JSON.stringify({ kind: "koko-preview-console", level: "log", message: "x".repeat(2001), at: "" }),
    JSON.stringify({ kind: "koko-preview-console", level: "log", message: "x", at: "y".repeat(513) }),
    JSON.stringify({ kind: "koko-preview-console", level: "log", message: 4, at: "" }),
  ];
  for (const data of bad) assert.equal(parsePreviewConsoleMessage(data, 7), null, data.slice(0, 60));
});

test("the capture script reports console calls, uncaught errors, failed resources, and rejections", () => {
  const posted = [];
  const original = [];
  const listeners = {};
  const fakeWindow = {
    console: Object.fromEntries(
      ["log", "info", "warn", "error", "debug"].map((level) => [
        level,
        (...args) => original.push([level, args]),
      ]),
    ),
    ReactNativeWebView: { postMessage: (data) => posted.push(data) },
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
  };
  fakeWindow.window = fakeWindow;
  const install = new Function("window", PREVIEW_CONSOLE_SCRIPT);
  install(fakeWindow);
  install(fakeWindow); // the after-load fallback must not double-install

  fakeWindow.console.log("hello", { code: 42 });
  fakeWindow.console.warn("careful");
  listeners.error({ target: fakeWindow, message: "boom", filename: "app.js", lineno: 3 });
  listeners.error({ target: { src: "http://localhost:5173/missing.png" } });
  listeners.unhandledrejection({ reason: new Error("nope") });

  const entries = posted.map((data) => parsePreviewConsoleMessage(data, 0));
  assert.deepEqual(
    entries.map((e) => [e.level, e.message, e.at]),
    [
      ["log", 'hello {"code":42}', ""],
      ["warn", "careful", ""],
      ["error", "boom", "app.js:3"],
      ["error", "Failed to load http://localhost:5173/missing.png", "http://localhost:5173/missing.png"],
      ["error", "Unhandled rejection: Error: nope", ""],
    ],
  );
  // The page's own console still runs, once per call.
  assert.deepEqual(original.map(([level]) => level), ["log", "warn"]);
});

test("the capture script bounds object values instead of dumping them", () => {
  const posted = [];
  const fakeWindow = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    ReactNativeWebView: { postMessage: (data) => posted.push(data) },
    addEventListener() {},
  };
  fakeWindow.window = fakeWindow;
  new Function("window", PREVIEW_CONSOLE_SCRIPT)(fakeWindow);
  fakeWindow.console.log({ blob: "x".repeat(5000) });
  const parsed = parsePreviewConsoleMessage(posted[0], 0);
  assert.ok(parsed.message.length <= 500, `message was ${parsed.message.length} chars`);
});

test("the capture script never splits a character at a cap", () => {
  const posted = [];
  const listeners = {};
  const fakeWindow = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    ReactNativeWebView: { postMessage: (data) => posted.push(data) },
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
  };
  fakeWindow.window = fakeWindow;
  new Function("window", PREVIEW_CONSOLE_SCRIPT)(fakeWindow);
  fakeWindow.console.log(`${"x".repeat(499)}😀y`);
  listeners.error({
    target: fakeWindow,
    message: "boom",
    filename: `${"y".repeat(511)}😀`,
    lineno: 3,
  });
  assert.equal(parsePreviewConsoleMessage(posted[0], 0).message, "x".repeat(499));
  assert.equal(parsePreviewConsoleMessage(posted[1], 0).at, "y".repeat(511));
});
