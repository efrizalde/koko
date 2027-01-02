import type { Diff as ThreadDiff, FileChange } from '../../../../packages/koko-client/src/types.ts'

const RASTER_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif)$/i

/** Whether a path is a raster image format the native `<img>` decodes directly. */
export function isImageFilePath(path: string): boolean {
  return RASTER_IMAGE_EXT.test(path)
}

/** Pick the commit range for a file in a single-repo or multi-repo group diff. */
export function diffRangeFor(
  diff: Pick<ThreadDiff, 'from' | 'to' | 'repos'> | null | undefined,
  file: Pick<FileChange, 'repo'>,
): { from: string; to: string } | null {
  if (!diff?.from || !diff?.to) return null
  if (file.repo && diff.repos?.length) {
    const member = diff.repos.find((r) => r.repo === file.repo)
    if (member) return { from: member.from, to: member.to }
  }
  return { from: diff.from, to: diff.to }
}

/** Build the daemon URL for a diff blob (raw image bytes or metadata JSON). */
export function diffBlobUrl(
  threadId: string,
  rev: string,
  path: string,
  options: { repo?: string; meta?: boolean } = {},
): string {
  const params = new URLSearchParams({ rev, path })
  if (options.repo) params.set('repo', options.repo)
  if (options.meta) params.set('meta', 'true')
  return `/threads/${encodeURIComponent(threadId)}/diff-blob?${params.toString()}`
}

/** Human-readable byte size (decimal-friendly binary units). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  // Promote at 1023.5 of a unit: rounding there would read "1024 KB"
  // for a file just under 1 MB, and "1024 MB" just under 1 GB.
  if (bytes < 1023.5 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1023.5 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** Compact delta label between two byte sizes. */
export function formatByteDelta(before: number, after: number): { label: string; sign: 'add' | 'del' | 'same' } {
  const delta = after - before
  if (delta === 0) return { label: 'same size', sign: 'same' }
  const sign = delta > 0 ? 'add' : 'del'
  const prefix = delta > 0 ? '+' : '−'
  const pct = before > 0 ? ` (${prefix}${Math.round((Math.abs(delta) / before) * 100)}%)` : ''
  return { label: `${prefix}${formatBytes(Math.abs(delta))}${pct}`, sign }
}

/** Parse a lowercase/uppercase hex string into bytes. */
export function parseHex(hex: string): Uint8Array {
  const clean = hex.trim()
  // A damaged header must read as absent, never as fabricated bytes:
  // parseInt alone would turn "zz" into 0 and "1z" into 1.
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return new Uint8Array(0)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export interface HexDiffByte {
  hex: string
  ascii: string
  changed: boolean
}

export interface HexDiffRow {
  offset: string
  bytes: HexDiffByte[]
  ascii: string
}

/** Build fixed-width hex + ASCII rows for a single header, flagging bytes differing from `other`. */
export function formatHexRows(bytes: Uint8Array, other?: Uint8Array, rowWidth = 16): HexDiffRow[] {
  if (!bytes.length) return []
  const rows: HexDiffRow[] = []
  for (let offset = 0; offset < bytes.length; offset += rowWidth) {
    const slice = bytes.subarray(offset, Math.min(offset + rowWidth, bytes.length))
    const rowBytes: HexDiffByte[] = []
    let ascii = ''
    for (let i = 0; i < slice.length; i++) {
      const value = slice[i]!
      const ch = value >= 0x20 && value <= 0x7e ? String.fromCharCode(value) : '.'
      const changed = other ? (offset + i >= other.length || other[offset + i] !== value) : false
      rowBytes.push({ hex: value.toString(16).padStart(2, '0'), ascii: ch, changed })
      ascii += ch
    }
    rows.push({
      offset: offset.toString(16).padStart(4, '0'),
      bytes: rowBytes,
      ascii,
    })
  }
  return rows
}

/** Aspect-preserving rendered size for GPUIX `<img>` (which requires explicit dimensions). */
export function fitImageBox(
  dims: { width: number; height: number } | null | undefined,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const safeMaxW = Math.max(48, Math.floor(maxWidth))
  const safeMaxH = Math.max(48, Math.floor(maxHeight))
  if (!dims || dims.width <= 0 || dims.height <= 0) {
    return { width: Math.min(280, safeMaxW), height: Math.min(180, safeMaxH) }
  }
  const scale = Math.min(1, safeMaxW / dims.width, safeMaxH / dims.height)
  return {
    width: Math.max(1, Math.round(dims.width * scale)),
    height: Math.max(1, Math.round(dims.height * scale)),
  }
}

/** Short human label for a git file status pill. */
export function binaryStatusLabel(status: FileChange['status']): string {
  switch (status) {
    case 'added': return 'Added'
    case 'deleted': return 'Deleted'
    case 'renamed': return 'Renamed'
    case 'copied': return 'Copied'
    case 'type_changed': return 'Type changed'
    default: return 'Modified'
  }
}
