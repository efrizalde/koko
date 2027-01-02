// An attachment's file name split for a narrow caption: the stem takes the
// ellipsis and a short trailing extension stays whole, so two same-prefix
// files of different kinds never read alike. Only a short extension splits
// off: dotfiles, trailing dots, dots in folder names, and long dotted
// suffixes keep truncating as one name.
import { graphemeClusters } from '../../../../packages/koko-client/src/text.ts'

export interface AttachmentNameParts {
  stem: string
  extension: string
}

export function splitAttachmentName(name: string): AttachmentNameParts {
  const separator = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  const dot = name.lastIndexOf('.')
  // The dot must sit inside the last path segment, with a stem before it:
  // a dotfile's leading dot names the file, it does not start an extension.
  if (dot <= separator + 1) return { stem: name, extension: '' }
  const extension = name.slice(dot)
  if (extension.length > 11 || !/^\.[A-Za-z0-9]+$/.test(extension)) return { stem: name, extension: '' }
  return { stem: name.slice(0, dot), extension }
}

// Rough glyph widths in em for the UI font. The estimate only decides how
// much stem to keep; it errs wide so the fitted name stays inside its box
// and the label's own truncation never has to cut the extension.
function glyphEm(char: string): number {
  if ('iljtf.,:;|\'! '.includes(char)) return 0.32
  if ('mwMW'.includes(char)) return 0.88
  if (char === '-') return 0.36
  if (char === '…') return 0.9
  if (/[A-Z0-9]/.test(char)) return 0.62
  return 0.54
}

function estimateWidth(text: string, size: number): number {
  let em = 0
  for (const char of text) em += glyphEm(char)
  return em * size * 1.08
}

/**
 * The name fitted to a fixed width as one string: stem, ellipsis, and the
 * whole extension adjacent, so the caption centers as a single unit instead
 * of a flex row leaving slack between the ellipsis and the extension.
 * Names without a short extension return unchanged and truncate as before.
 */
export function fitAttachmentName(name: string, maxWidth: number, size: number): string {
  const { stem, extension } = splitAttachmentName(name)
  if (!extension || estimateWidth(name, size) <= maxWidth) return name
  const clusters = graphemeClusters(stem)
  let kept = ''
  for (const cluster of clusters) {
    if (estimateWidth(kept + cluster + '…' + extension, size) > maxWidth) break
    kept += cluster
  }
  return (kept || clusters[0] || '') + '…' + extension
}
