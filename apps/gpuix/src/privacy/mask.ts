// Display masking for sharing or recording the window: find the sensitive
// details in a piece of text so a surface can paint over them without touching
// the stored, sent, or copied text. Detection reuses the composer's secret
// catcher (known key prefixes, assignments, private keys, credentialed URLs)
// and adds emails, pairing codes named as such, and guest/invitation link
// parameters. It is a best effort, never a guarantee: a secret with no known
// shape can be missed, which the setting's own description says out loud.
import { findSecrets } from '../composer/secretCatcher.ts'

export interface SensitiveRange { start: number; end: number }

/** What a masked detail reads as, whatever its real length was. */
export const MASK = '••••••••'

const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g
/** A pairing code only counts when the text calls it one; six bare digits are usually something else. */
const PAIRING_CODE = /\b(?:pairing|invitation|guest|access)\s+code\b[^0-9]{0,24}?(\d{3}[\s-]?\d{3}|\d{6})\b/gi
/** `?code=…`, `&token=…` and friends inside a link: the value is the guest's way in. */
const LINK_SECRET = /[?&](?:code|token|invite|invitation|guest|key|secret|password)=([^&\s"'<>]+)/gi
/** A known key prefix whose body was split across lines while streaming or pasting. */
const SPLIT_KEY = /(?<![A-Za-z0-9_-])(?:sk-ant-|sk-(?:proj-|svcacct-|admin-)?|gh[pousr]_|github_pat_|glpat-|sk_live_|rk_live_|xox[abposr]-)[A-Za-z0-9_-]{8,}(?:\n[ \t]*[A-Za-z0-9_-]{8,})+/g

/** Cheap gate so ordinary labels never pay for the full secret scan. */
const HINT = /@|sk-|gh[pousr]_|github_pat_|glpat-|sk_live_|rk_live_|xox|AKIA|ASIA|AIza|eyJ|PRIVATE KEY|:\/\/[^/\s]+:[^/\s]+@|(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)\s*[=:]|(?:pairing|invitation|guest|access)\s+code|[?&](?:code|token|invite|invitation|guest|key|secret|password)=/i

/** Every sensitive range in `text`, in order, overlaps merged. */
export function sensitiveRanges(text: string): SensitiveRange[] {
  if (text.length < 6 || !HINT.test(text)) return []
  const ranges: SensitiveRange[] = []
  for (const match of findSecrets(text)) {
    // The match may carry its `NAME=`; only the value itself is hidden.
    const at = text.indexOf(match.value, match.start)
    ranges.push(at >= 0 ? { start: at, end: at + match.value.length } : { start: match.start, end: match.end })
  }
  for (const match of text.matchAll(EMAIL)) ranges.push({ start: match.index, end: match.index + match[0].length })
  for (const match of text.matchAll(PAIRING_CODE)) {
    const at = match.index + match[0].length - match[1]!.length
    ranges.push({ start: at, end: at + match[1]!.length })
  }
  for (const match of text.matchAll(LINK_SECRET)) {
    const at = match.index + match[0].length - match[1]!.length
    ranges.push({ start: at, end: at + match[1]!.length })
  }
  for (const match of text.matchAll(SPLIT_KEY)) {
    if (match[0].replace(/\s/g, '').length >= 32) ranges.push({ start: match.index, end: match.index + match[0].length })
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: SensitiveRange[] = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

/** `text` with every sensitive detail replaced by the mask; unchanged when nothing is detected. */
export function maskSensitiveText(text: string): string {
  const ranges = sensitiveRanges(text)
  if (!ranges.length) return text
  let out = ''
  let at = 0
  for (const range of ranges) {
    out += text.slice(at, range.start) + MASK
    at = range.end
  }
  return out + text.slice(at)
}
