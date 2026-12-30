// A provider retry notice, in the words both clients show while it waits.
// Only fields a harness actually reported are used: a delay with no attempt
// still counts down, an attempt with no delay never invents a wait, and a
// notice with neither reads exactly as the daemon wrote it.

import { clipGraphemesWithin } from "./text.ts";

export interface RetryNoticeBlock {
  text: string;
  /** When the daemon recorded the notice. The countdown runs from here. */
  at: string;
  data?: unknown;
}

/** A reported wait longer than this is not a countdown a person watches. */
const MAX_COUNTDOWN_MS = 60 * 60 * 1000;
const MAX_LINE_CHARS = 180;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isRetryNotice(data: unknown): boolean {
  return record(data)?.kind === "provider_retry";
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function retryFields(data: unknown): { delayMs: number | null; attempt: number | null; max: number | null } {
  const outer = record(data);
  // Claude Code's fields ride under `api_retry`; a daemon-written retry
  // carries them under `retry`. Either way the names are the harness's own.
  const inner = record(outer?.api_retry) ?? record(outer?.retry) ?? outer;
  const delay = inner?.retry_delay_ms;
  return {
    delayMs: typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : null,
    attempt: positiveInt(inner?.attempt),
    max: positiveInt(inner?.max_retries),
  };
}

/** The reason on one clipped line, so a long provider error never pushes the thread around. */
function oneLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim();
  return clipGraphemesWithin(line, MAX_LINE_CHARS);
}

/**
 * Milliseconds until the next attempt, clamped to the reported delay so
 * clock skew between daemon and client never shows a negative or absurd
 * wait. Null when there is nothing to count down: no reported delay, a
 * delay too long to watch, or a turn that is no longer running.
 */
export function retryRemainingMs(block: RetryNoticeBlock, nowMs: number, live: boolean): number | null {
  if (!live || !isRetryNotice(block.data)) return null;
  const { delayMs } = retryFields(block.data);
  const at = Date.parse(block.at);
  if (delayMs === null || delayMs > MAX_COUNTDOWN_MS || !Number.isFinite(at)) return null;
  return Math.min(delayMs, Math.max(0, at + delayMs - nowMs));
}

/** The notice line at `nowMs`: counting down while live, retrying now once due, settled text after. */
export function retryNoticeText(block: RetryNoticeBlock, nowMs: number, live: boolean): string {
  const text = oneLine(block.text);
  const remaining = retryRemainingMs(block, nowMs, live);
  if (remaining === null) return text;
  const wait =
    remaining <= 0
      ? "now"
      : remaining <= 59_000
        ? `in ${Math.ceil(remaining / 1000)} s`
        : `in ${Math.ceil(remaining / 60_000)} min`;
  const stated = /\b[Rr]etrying (?:now|in under a second|in \d+ (?:s|min))\b/;
  if (stated.test(text)) return text.replace(stated, `Retrying ${wait}`);
  const { attempt, max } = retryFields(block.data);
  const of = attempt !== null && max !== null && max >= attempt ? ` of ${max}` : "";
  const suffix = attempt !== null ? `Retrying ${wait} (attempt ${attempt}${of}).` : `Retrying ${wait}.`;
  return text ? `${text} ${suffix}` : suffix;
}
