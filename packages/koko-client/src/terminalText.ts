// Terminal output as plain display text, shared by desktop and mobile: every
// cleaning path (job logs, sign-in output, command previews, suggested
// commands) applies this one rule so no path can drift from the others.

/**
 * Every ANSI escape: CSI (colours, cursor), OSC (titles, links), the other
 * string sequences (DCS, SOS, PM, APC: a graphics or status payload, removed
 * whole so it never survives as stray text), charset-designation and other
 * intermediate sequences (`ESC ( B`, removed whole so the final letter never
 * survives either), and lone two-byte escapes. A sequence cut off by the end
 * of its line, or by the next escape, is removed with what it carried and
 * no further: a truncated log line names no title and paints no colour, and
 * the lines after it stay.
 */
// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\r\n]*(?:\u0007|\u001b\\|(?=[\u001b\r\n])|$)|\u001b[PX^_][^\u001b\r\n]*(?:\u001b\\|(?=[\u001b\r\n])|$)|\u001b\[[0-?]*[ -/]*(?=[\r\n]|$)|\u001b[ -/]+[0-~]|\u001b[0-~]|\u001b[ -/]*(?=[\r\n]|$)/g

/** Terminal text with escapes removed and line endings normalized to `\n`. Ordinary text, parentheses included, is untouched. */
export function stripAnsi(text: string): string {
  return text.replace(ESCAPES, "").replace(/\r\n|\r/g, "\n")
}
