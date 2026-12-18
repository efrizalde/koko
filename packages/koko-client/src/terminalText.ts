// Terminal output as plain display text, shared by desktop and mobile: every
// cleaning path (job logs, sign-in output, command previews, suggested
// commands) applies this one rule so no path can drift from the others.

/**
 * Every ANSI escape: CSI (colours, cursor), OSC (titles, links),
 * charset-designation and other intermediate sequences (`ESC ( B`, removed
 * whole so the final letter never survives as stray text), and lone
 * two-byte escapes.
 */
// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[ -/]+[0-~]|\u001b[@-Z\\-_]/g

/** Terminal text with escapes removed and line endings normalized to `\n`. Ordinary text, parentheses included, is untouched. */
export function stripAnsi(text: string): string {
  return text.replace(ESCAPES, "").replace(/\r\n|\r/g, "\n")
}
