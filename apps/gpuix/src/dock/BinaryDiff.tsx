import { memo, useEffect, useMemo, useState } from 'react'
import type { FileChange } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { threadClientOrNull } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { storeImageBytes } from '../transcript/imageFiles.ts'
import { parseSize } from '../transcript/images.tsx'
import { alpha } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { LoadingLines } from './loading.tsx'
import {
  binaryStatusLabel,
  diffBlobUrl,
  fitImageBox,
  formatByteDelta,
  formatBytes,
  formatHexRows,
  isImageFilePath,
  parseHex,
} from './binaryDiffInfo.ts'

interface BlobImageSide {
  kind: 'image'
  src: string
  width: number | null
  height: number | null
  size: number
  oid: string | null
}

interface BlobMetaSide {
  kind: 'meta'
  label: string
  size: number
  oid: string | null
  headerHex: string
}

type BlobSide = BlobImageSide | BlobMetaSide | { kind: 'missing' } | { kind: 'error'; message: string }

interface LoadedBinaryDiff {
  before: BlobSide
  after: BlobSide
}

const CACHE_LIMIT = 96
const cache = new Map<string, LoadedBinaryDiff>()

function rememberCache(key: string, value: LoadedBinaryDiff) {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
}

async function fetchMetaSide(
  threadId: string,
  rev: string,
  filePath: string,
  repo: string | undefined,
  signal: AbortSignal,
): Promise<BlobSide> {
  const client = threadClientOrNull(threadId)
  if (!client) return { kind: 'error', message: 'Not connected to daemon' }
  const res = await client.fetch(diffBlobUrl(threadId, rev, filePath, { repo, meta: true }), { signal })
  if (!res.ok) return { kind: 'error', message: `Unable to inspect binary (${res.status})` }
  const json = await res.json() as { exists?: boolean; oid?: string; size?: number; kind?: string; header_hex?: string }
  if (!json.exists) return { kind: 'missing' }
  return {
    kind: 'meta',
    label: json.kind ?? 'Binary file',
    size: json.size ?? 0,
    oid: json.oid ?? null,
    headerHex: json.header_hex ?? '',
  }
}

async function fetchSide(
  threadId: string,
  rev: string,
  filePath: string,
  repo: string | undefined,
  preferImage: boolean,
  signal: AbortSignal,
): Promise<BlobSide> {
  if (!preferImage) return fetchMetaSide(threadId, rev, filePath, repo, signal)
  const client = threadClientOrNull(threadId)
  if (!client) return { kind: 'error', message: 'Not connected to daemon' }
  const res = await client.fetch(diffBlobUrl(threadId, rev, filePath, { repo }), { signal })
  if (res.status === 404) return { kind: 'missing' }
  if (res.status === 413 || res.status === 415) {
    return fetchMetaSide(threadId, rev, filePath, repo, signal)
  }
  if (!res.ok) return { kind: 'error', message: `Unable to load image (${res.status})` }
  const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png'
  const raw = new Uint8Array(await res.arrayBuffer())
  const dims = parseSize(raw)
  const src = await storeImageBytes(raw, mime)
  const oid = res.headers.get('x-blob-oid')
  const sizeHeader = res.headers.get('x-blob-size')
  const size = sizeHeader ? Number.parseInt(sizeHeader, 10) || raw.byteLength : raw.byteLength
  return {
    kind: 'image',
    src,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    size,
    oid,
  }
}

function dimsLabel(side: BlobImageSide): string | null {
  return side.width && side.height ? `${side.width}×${side.height}` : null
}

function shortOid(oid: string | null): string | null {
  return oid ? oid.slice(0, 7) : null
}

/**
 * Rich diff body for binary and image files:
 * - Raster images render visually (single card for added/deleted, Side by side
 *   or Overlay blend for modified) with dimensions, byte size, and delta.
 * - Non-image binaries show detected format, size delta, short blob OID, and
 *   an expandable header hex comparison.
 */
export const BinaryDiff = memo(function BinaryDiff({
  threadId,
  file,
  from,
  to,
  viewportWidth = 0,
  compact = false,
}: {
  threadId: string
  file: Pick<FileChange, 'path' | 'old_path' | 'status' | 'repo'>
  from: string | null | undefined
  to: string | null | undefined
  viewportWidth?: number
  compact?: boolean
}) {
  const t = useTheme()
  const preferImage = isImageFilePath(file.path) || (file.old_path ? isImageFilePath(file.old_path) : false)
  const oldPath = file.old_path ?? file.path
  const cacheKey = from && to ? `${threadId}:${from}:${to}:${file.repo ?? ''}:${oldPath}:${file.path}:${preferImage ? 'img' : 'bin'}` : null
  const [result, setResult] = useState<LoadedBinaryDiff | null>(() => (cacheKey ? cache.get(cacheKey) ?? null : null))
  const [mode, setMode] = useState<'side' | 'overlay'>('side')
  const [opacity, setOpacity] = useState<number>(0.5)
  const [showHex, setShowHex] = useState(false)

  useEffect(() => {
    if (!cacheKey || !from || !to) return
    const cached = cache.get(cacheKey)
    if (cached) {
      setResult(cached)
      return
    }
    const controller = new AbortController()
    let active = true
    setResult(null)
    const beforePromise = file.status === 'added'
      ? Promise.resolve<BlobSide>({ kind: 'missing' })
      : fetchSide(threadId, from, oldPath, file.repo ?? undefined, preferImage, controller.signal)
    const afterPromise = file.status === 'deleted'
      ? Promise.resolve<BlobSide>({ kind: 'missing' })
      : fetchSide(threadId, to, file.path, file.repo ?? undefined, preferImage, controller.signal)
    void Promise.all([beforePromise, afterPromise]).then(([before, after]) => {
      if (!active) return
      const loaded = { before, after }
      if (before.kind !== 'error' && after.kind !== 'error') rememberCache(cacheKey, loaded)
      setResult(loaded)
    }).catch((err: unknown) => {
      if (!active || controller.signal.aborted) return
      const message = err instanceof Error ? err.message : 'Unable to load binary diff'
      setResult({ before: { kind: 'error', message }, after: { kind: 'missing' } })
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [cacheKey, threadId, from, to, oldPath, file.path, file.repo, file.status, preferImage])

  if (!from || !to) {
    return <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>Binary file changed</Label>
  }
  if (!result) {
    return <div style={{ padding: 8 }}><LoadingLines lines={compact ? 1 : 2} testId={`dock-binary-loading-${file.path}`} /></div>
  }

  const { before, after } = result
  const bothImages = before.kind === 'image' && after.kind === 'image'
  const oneImage = (before.kind === 'image' && after.kind === 'missing') || (after.kind === 'image' && before.kind === 'missing')

  if (bothImages || oneImage) {
    return (
      <ImageDiffView
        file={file}
        before={before.kind === 'image' ? before : null}
        after={after.kind === 'image' ? after : null}
        mode={mode}
        onMode={setMode}
        opacity={opacity}
        onOpacity={setOpacity}
        viewportWidth={viewportWidth}
        compact={compact}
      />
    )
  }

  return (
    <BinaryMetaDiffView
      file={file}
      before={before}
      after={after}
      showHex={showHex}
      onToggleHex={() => setShowHex((v) => !v)}
    />
  )
})

function ImageDiffView({
  file,
  before,
  after,
  mode,
  onMode,
  opacity,
  onOpacity,
  viewportWidth,
  compact,
}: {
  file: Pick<FileChange, 'path' | 'status'>
  before: BlobImageSide | null
  after: BlobImageSide | null
  mode: 'side' | 'overlay'
  onMode: (mode: 'side' | 'overlay') => void
  opacity: number
  onOpacity: (value: number) => void
  viewportWidth: number
  compact: boolean
}) {
  const t = useTheme()
  const canvasBg = t.variant === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)'
  const maxHeight = compact ? 220 : 320
  const usableWidth = Math.max(240, viewportWidth > 0 ? viewportWidth - 48 : compact ? 520 : 720)
  const both = !!before && !!after
  const singleWidth = Math.min(usableWidth - 16, compact ? 420 : 520)
  const sideWidth = Math.max(120, Math.floor((usableWidth - 28) / 2))

  const sizeDelta = both ? formatByteDelta(before.size, after.size) : null
  const deltaColor = sizeDelta?.sign === 'add' ? t.green : sizeDelta?.sign === 'del' ? t.red : t.textTertiary
  const dimsChanged = both && (before.width !== after.width || before.height !== after.height)
  const statusBadge = binaryStatusLabel(file.status)
  const badgeColor = file.status === 'added' ? t.green : file.status === 'deleted' ? t.red : t.textSecondary

  const renderCard = (side: BlobImageSide, kind: 'before' | 'after', maxW: number) => {
    const isAfter = kind === 'after'
    const tint = isAfter ? t.green : t.red
    const box = fitImageBox(side.width && side.height ? { width: side.width, height: side.height } : null, maxW - 16, maxHeight)
    const d = dimsLabel(side)
    return (
      <div
        testId={`binary-image-${kind}-${file.path}`}
        style={{
          display: 'flex',
          flexDirection: 'column',
          flexGrow: both && mode === 'side' ? 1 : 0,
          flexShrink: 1,
          flexBasis: both && mode === 'side' ? 0 : undefined,
          minWidth: 0,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: alpha(tint, t.variant === 'dark' ? 0.32 : 0.28),
          overflow: 'hidden',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, backgroundColor: alpha(tint, t.variant === 'dark' ? 0.1 : 0.08), borderBottomWidth: 1, borderColor: alpha(tint, 0.2) }}>
          <Label size={11} weight={600} color={tint}>{isAfter ? (both ? 'After' : 'Added') : (both ? 'Before' : 'Deleted')}</Label>
          <div style={{ flexGrow: 1 }} />
          {d && <Label size={11} color={t.textSecondary}>{d}</Label>}
          <Label size={11} color={t.textTertiary}>{formatBytes(side.size)}</Label>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 8, backgroundColor: canvasBg, minHeight: Math.min(80, box.height + 16) }}>
          <img src={side.src} alt={`${file.path} (${kind})`} objectFit="contain" style={{ width: box.width, height: box.height, borderRadius: 4 }} />
        </div>
      </div>
    )
  }

  const overlayDims = useMemo(() => {
    if (!before || !after) return null
    const w = Math.max(before.width ?? 0, after.width ?? 0)
    const h = Math.max(before.height ?? 0, after.height ?? 0)
    return w > 0 && h > 0 ? { width: w, height: h } : null
  }, [before, after])
  const overlayBox = fitImageBox(overlayDims, singleWidth - 16, maxHeight)

  return (
    <div testId={`dock-image-diff-${file.path}`} style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Label size={10} weight={600} color={badgeColor} style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 1, paddingBottom: 1, borderRadius: 999, backgroundColor: alpha(badgeColor, 0.14) }}>
          {statusBadge}
        </Label>
        {both && (
          <>
            {dimsChanged && (
              <Label size={11} color={t.textSecondary}>
                {`${dimsLabel(before) ?? '?'} → ${dimsLabel(after) ?? '?'}`}
              </Label>
            )}
            <Label size={11} color={t.textSecondary}>{`${formatBytes(before.size)} → ${formatBytes(after.size)}`}</Label>
            {sizeDelta && <Label size={11} color={deltaColor}>{sizeDelta.label}</Label>}
          </>
        )}
        <div style={{ flexGrow: 1 }} />
        {both && (
          <Segmented
            testId={`image-diff-mode-${file.path}`}
            aria-label="Image comparison mode"
            size="sm"
            value={mode}
            onChange={(value) => onMode(value === 'overlay' ? 'overlay' : 'side')}
            options={[
              { value: 'side', label: 'Side by side' },
              { value: 'overlay', label: 'Overlay' },
            ]}
          />
        )}
      </div>

      {!both ? (
        <div style={{ display: 'flex', alignItems: 'flex-start' }}>
          {after ? renderCard(after, 'after', singleWidth) : before ? renderCard(before, 'before', singleWidth) : null}
        </div>
      ) : mode === 'side' ? (
        <div style={{ display: 'flex', alignItems: 'stretch', gap: 10, minWidth: 0 }}>
          {renderCard(before, 'before', sideWidth)}
          {renderCard(after, 'after', sideWidth)}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 10, borderRadius: 6, borderWidth: 1, borderColor: t.borderLight, backgroundColor: canvasBg }}>
            <div style={{ position: 'relative', width: overlayBox.width, height: overlayBox.height }}>
              <img src={before.src} alt={`${file.path} (before)`} objectFit="contain" style={{ position: 'absolute', left: 0, top: 0, width: overlayBox.width, height: overlayBox.height, borderRadius: 4 }} />
              <img src={after.src} alt={`${file.path} (after)`} objectFit="contain" style={{ position: 'absolute', left: 0, top: 0, width: overlayBox.width, height: overlayBox.height, borderRadius: 4, opacity }} />
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {[
              { label: 'Before', value: 0 },
              { label: '25%', value: 0.25 },
              { label: '50%', value: 0.5 },
              { label: '75%', value: 0.75 },
              { label: 'After', value: 1 },
            ].map((step) => (
              <Button
                key={step.label}
                size="sm"
                variant={opacity === step.value ? 'secondary' : 'ghost'}
                onClick={() => onOpacity(step.value)}
              >
                {step.label}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function BinaryMetaDiffView({
  file,
  before,
  after,
  showHex,
  onToggleHex,
}: {
  file: Pick<FileChange, 'path' | 'status'>
  before: BlobSide
  after: BlobSide
  showHex: boolean
  onToggleHex: () => void
}) {
  const t = useTheme()
  const beforeMeta = before.kind === 'meta' ? before : null
  const afterMeta = after.kind === 'meta' ? after : null
  const kindLabel = afterMeta?.label ?? beforeMeta?.label ?? 'Binary file'
  const statusBadge = binaryStatusLabel(file.status)
  const badgeColor = file.status === 'added' ? t.green : file.status === 'deleted' ? t.red : t.textSecondary

  const sizeSummary = beforeMeta && afterMeta
    ? `${formatBytes(beforeMeta.size)} → ${formatBytes(afterMeta.size)}`
    : afterMeta
      ? formatBytes(afterMeta.size)
      : beforeMeta
        ? `${formatBytes(beforeMeta.size)} deleted`
        : null
  const delta = beforeMeta && afterMeta ? formatByteDelta(beforeMeta.size, afterMeta.size) : null
  const deltaColor = delta?.sign === 'add' ? t.green : delta?.sign === 'del' ? t.red : t.textTertiary

  const beforeOid = shortOid(beforeMeta?.oid ?? null)
  const afterOid = shortOid(afterMeta?.oid ?? null)
  const oidLabel = beforeOid && afterOid ? `${beforeOid} → ${afterOid}` : afterOid ?? beforeOid

  const beforeBytes = useMemo(() => (beforeMeta ? parseHex(beforeMeta.headerHex) : new Uint8Array(0)), [beforeMeta])
  const afterBytes = useMemo(() => (afterMeta ? parseHex(afterMeta.headerHex) : new Uint8Array(0)), [afterMeta])
  const hasHex = beforeBytes.length > 0 || afterBytes.length > 0

  if (before.kind === 'error' && !afterMeta) {
    return <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>{`Binary file changed · ${before.message}`}</Label>
  }
  if (after.kind === 'error' && !beforeMeta) {
    return <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>{`Binary file changed · ${after.message}`}</Label>
  }

  return (
    <div testId={`dock-binary-diff-${file.path}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Label size={10} weight={600} color={badgeColor} style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 1, paddingBottom: 1, borderRadius: 999, backgroundColor: alpha(badgeColor, 0.14) }}>
          {statusBadge}
        </Label>
        <Label size={11} weight={500} color={t.textSecondary}>{kindLabel}</Label>
        {sizeSummary && <Label size={11} color={t.textTertiary}>{sizeSummary}</Label>}
        {delta && <Label size={11} color={deltaColor}>{delta.label}</Label>}
        {oidLabel && <Label size={11} font={FONT_MONO} color={t.textTertiary}>{oidLabel}</Label>}
        <div style={{ flexGrow: 1 }} />
        {hasHex && (
          <Button size="sm" variant="ghost" testId={`binary-hex-toggle-${file.path}`} onClick={onToggleHex}>
            {showHex ? 'Hide header' : 'Inspect header'}
          </Button>
        )}
      </div>
      {showHex && hasHex && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.variant === 'dark' ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.02)' }}>
          {beforeBytes.length > 0 && (
            <HexDumpBlock title={afterBytes.length > 0 ? 'Before (first 64 bytes)' : 'Deleted header (first 64 bytes)'} bytes={beforeBytes} other={afterBytes.length > 0 ? afterBytes : undefined} tint={t.red} />
          )}
          {afterBytes.length > 0 && (
            <HexDumpBlock title={beforeBytes.length > 0 ? 'After (first 64 bytes)' : 'Added header (first 64 bytes)'} bytes={afterBytes} other={beforeBytes.length > 0 ? beforeBytes : undefined} tint={t.green} />
          )}
        </div>
      )}
    </div>
  )
}

function HexDumpBlock({ title, bytes, other, tint }: { title: string; bytes: Uint8Array; other?: Uint8Array; tint: string }) {
  const t = useTheme()
  const rows = useMemo(() => formatHexRows(bytes, other, 16), [bytes, other])
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Label size={10} weight={600} color={tint}>{title}</Label>
      {rows.map((row) => (
        <div key={row.offset} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Label size={11} font={FONT_MONO} color={t.textTertiary} style={{ width: 34, flexShrink: 0 }}>{row.offset}</Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'nowrap', flexShrink: 0 }}>
            {row.bytes.map((b, i) => (
              <Label
                key={i}
                size={11}
                font={FONT_MONO}
                color={b.changed ? tint : t.textSecondary}
                style={{ width: 18, textAlign: 'center', borderRadius: 2, ...(b.changed ? { backgroundColor: alpha(tint, 0.16) } : {}) }}
              >
                {b.hex}
              </Label>
            ))}
          </div>
          <Label size={11} font={FONT_MONO} color={t.textTertiary} style={{ marginLeft: 4 }}>{row.ascii}</Label>
        </div>
      ))}
    </div>
  )
}
