// Preview console on the phone (#217, mobile parity): the page reports its
// console calls, uncaught errors, rejections, and failed resources through
// the WebView message channel. The capture script is injected before the
// page's own scripts where the platform allows, so opening the panel later
// still shows early errors. Entries buffer per page, bounded, and a new page
// starts empty, so they never leak across preview sessions. Page output is
// untrusted text: bounded in the page, bounded again here, rendered as text
// only. The same caps and buffer shape as the desktop panel
// (apps/gpuix/src/preview/console.ts).

export type PreviewConsoleLevel = "log" | "info" | "warn" | "error" | "debug";
export type PreviewConsoleFilter = "all" | "log" | "warn" | "error";

export interface PreviewConsoleEntry {
  level: PreviewConsoleLevel;
  message: string;
  /** Source location the page reported, empty when none. */
  at: string;
  /** When Koko received it, epoch ms. */
  receivedAt: number;
}

export const PREVIEW_CONSOLE_MAX_ENTRIES = 300;
const MAX_MESSAGE = 2000;
const MAX_SOURCE = 512;
const LEVELS: readonly string[] = ["log", "info", "warn", "error", "debug"];

export interface PreviewConsoleBuffer {
  entries: PreviewConsoleEntry[];
  /** Entries dropped because the buffer was full. */
  dropped: number;
}

export const emptyPreviewConsole: PreviewConsoleBuffer = { entries: [], dropped: 0 };

export function appendPreviewConsole(
  buffer: PreviewConsoleBuffer,
  entry: PreviewConsoleEntry,
): PreviewConsoleBuffer {
  const entries = [...buffer.entries, entry];
  const overflow = entries.length - PREVIEW_CONSOLE_MAX_ENTRIES;
  if (overflow <= 0) return { entries, dropped: buffer.dropped };
  return { entries: entries.slice(overflow), dropped: buffer.dropped + overflow };
}

export function filterPreviewConsole(
  entries: readonly PreviewConsoleEntry[],
  filter: PreviewConsoleFilter,
): PreviewConsoleEntry[] {
  if (filter === "all") return [...entries];
  if (filter === "log")
    return entries.filter((e) => e.level === "log" || e.level === "info" || e.level === "debug");
  return entries.filter((e) => e.level === filter);
}

const pad = (value: number) => String(value).padStart(2, "0");

export function previewConsoleTime(receivedAt: number): string {
  const date = new Date(receivedAt);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Plain text for Copy: one line per entry, time, level, message, source. */
export function previewConsoleText(
  entries: readonly PreviewConsoleEntry[],
  dropped = 0,
): string {
  const lines = entries.map(
    (e) => `${previewConsoleTime(e.receivedAt)} ${e.level} ${e.message}${e.at ? ` (${e.at})` : ""}`,
  );
  if (dropped > 0) lines.unshift(`${dropped} earlier ${dropped === 1 ? "entry" : "entries"} dropped`);
  return lines.join("\n");
}

/**
 * One message from the page, validated. Anything that is not a bounded
 * console entry from the capture script is dropped, never shown. The page
 * can post to this channel itself, so nothing here trusts it.
 */
export function parsePreviewConsoleMessage(
  data: string,
  receivedAt: number,
): PreviewConsoleEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { kind, level, message, at } = parsed as Record<string, unknown>;
  if (kind !== "koko-preview-console") return null;
  if (typeof level !== "string" || !LEVELS.includes(level)) return null;
  if (typeof message !== "string" || !message || message.length > MAX_MESSAGE) return null;
  if (typeof at !== "string" || at.length > MAX_SOURCE) return null;
  return { level: level as PreviewConsoleLevel, message, at, receivedAt };
}

/**
 * Injected into the previewed page. Wraps the page console and always calls
 * the original, so page behavior is unchanged. Values are formatted in the
 * page and bounded (500 chars per argument, 2000 per message, 512 per
 * source), the desktop bridge caps. Installed before content loads and again
 * after load as a fallback; the guard keeps one install per document.
 */
export const PREVIEW_CONSOLE_SCRIPT = `(function () {
  if (window.__kokoConsole) return true;
  window.__kokoConsole = true;
  function fmt(v) {
    try {
      if (v instanceof Error) return (v.name || "Error") + ": " + (v.message || "");
      if (typeof v === "string") return v;
      if (v === null || v === undefined || typeof v !== "object") return String(v);
      var s = JSON.stringify(v);
      return s === undefined ? String(v) : s;
    } catch (e) {
      try { return String(v); } catch (x) { return "[unprintable]"; }
    }
  }
  function cap(s, n) {
    if (s.length <= n) return s;
    var cut = s.charCodeAt(n - 1);
    // Never leave half of a surrogate pair at the cut.
    return s.slice(0, cut >= 0xd800 && cut <= 0xdbff ? n - 1 : n);
  }
  function report(level, message, source) {
    try {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        kind: "koko-preview-console",
        level: level,
        message: cap(String(message), 2000),
        at: cap(String(source || ""), 512)
      }));
    } catch (e) {}
  }
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    var f = window.console[level];
    if (typeof f !== "function") return;
    window.console[level] = function () {
      try {
        report(level, [].map.call(arguments, function (a) { return cap(fmt(a), 500); }).join(" "));
      } catch (e) {}
      return f.apply(window.console, arguments);
    };
  });
  window.addEventListener("error", function (e) {
    var t = e.target;
    if (t && t !== window && (t.src || t.href)) {
      report("error", "Failed to load " + (t.src || t.href), t.src || t.href);
      return;
    }
    if (e.message) report("error", e.message, e.filename ? e.filename + (e.lineno ? ":" + e.lineno : "") : "");
  }, true);
  window.addEventListener("unhandledrejection", function (e) {
    report("error", "Unhandled rejection: " + cap(fmt(e.reason), 500));
  });
  return true;
})();`;
