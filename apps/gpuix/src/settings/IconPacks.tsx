// Settings › Appearance › Icons: the six predownloaded sets as preview
// cards (Line default), installed downloadable packs as rows, and a
// collapsed "More icon packs" list where every other catalogue style
// downloads on demand (icons/iconPacks.ts). One action per row state:
// pick an installed set, download a pack (which applies it), update, or
// delete. Downloads show progress in place; failures keep the current
// set and say why. Identity marks never change with the set.
import { useEffect, useState } from 'react'
import { Label, useTheme } from '../ui.tsx'
import { glyph, Icon } from '../icons.tsx'
import {
  DEFAULT_ICON_SET, ICON_SETS, refreshIconAppearance, setIconSet, resolvePackSvg, useIconSet,
} from '../icons/iconSets.ts'
import {
  DOWNLOADABLE_PACKS, ICON_PACK_QUOTA_BYTES, formatPackSize, installedBytes,
  registerDownloadedArtwork, packUpdateAvailable, type IconPack, type InstalledIndex, type PackDownloadProgress,
} from '../icons/iconPacks.ts'
import {
  deleteInstalledPack, downloadAndInstallPack, fetchPackPreview, loadInstalledIndex,
  loadInstalledPack,
} from '../icons/iconPackStore.ts'
import { Switch } from '../kit/Switch.tsx'
import { setIconAnimation, useIconAnimation } from '../motion/iconMotion.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { PageBlock, SectionHeading } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { toast } from '../shell/toasts.tsx'
import { iconPacksSpoken } from './iconPacksSpoken.ts'

const ICON_PREVIEW = ['home-01', 'folder-01', 'notification-03', 'settings-01', 'search-01', 'pin'] as const

function coverageNote(pack: IconPack): string {
  return pack.glyphCount < 347
    ? ` · ${pack.glyphCount} of 347 glyphs, the rest Anime`
    : ''
}

function PackPreview({ pack, svg }: { pack: IconPack; svg: string | null }) {
  const t = useTheme()
  if (!svg) {
    return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0 }}>
      <Icon source={glyph('home-01')} set="current" size={18} color={t.textSecondary} />
    </div>
  }
  const preview = resolvePackSvg(svg, pack, t.text)
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0, pointerEvents: 'none' }}>
    {preview.kind === 'svg'
      ? <Icon source={preview.source} size={20} color={t.text} />
      : <img src={preview.src} alt="" objectFit="contain" style={{ width: 20, height: 20, opacity: preview.opacity, pointerEvents: 'none' }} />}
  </div>
}

function ProgressBar({ progress }: { progress: PackDownloadProgress }) {
  const c = useControls()
  const fraction = progress.bytesTotal > 0
    ? Math.min(1, progress.bytesDone / progress.bytesTotal)
    : 0
  return <div style={{ height: 3, borderRadius: 2, backgroundColor: c.ink(0.1), overflow: 'hidden', marginTop: 6, width: '100%' }}>
    <div style={{ height: 3, width: `${Math.round(fraction * 100)}%`, backgroundColor: c.accentFg }} />
  </div>
}

export function IconSetPicker() {
  const t = useTheme()
  const c = useControls()
  const active = useIconSet()
  const animate = useIconAnimation()
  const [index, setIndex] = useState<InstalledIndex>(() => loadInstalledIndex())
  const [moreOpen, setMoreOpen] = useState(false)
  const [downloading, setDownloading] = useState<Record<string, PackDownloadProgress & { updating: boolean }>>({})
  const [remotePreviews, setRemotePreviews] = useState<Record<string, string | null>>({})

  const installedDownloadable = DOWNLOADABLE_PACKS.filter(pack => index.packs[pack.id])
  const downloadable = DOWNLOADABLE_PACKS.filter(pack => !index.packs[pack.id])

  // Previews for packs that are not installed are fetched only while the
  // list is open, one small house glyph each, and kept in memory only.
  useEffect(() => {
    if (!moreOpen) return
    let live = true
    void (async () => {
      for (const pack of downloadable) {
        if (!live) return
        if (remotePreviews[pack.id] !== undefined) continue
        const preview = await fetchPackPreview(pack)
        if (live) setRemotePreviews(current => ({ ...current, [pack.id]: preview }))
      }
    })()
    return () => { live = false }
    // downloadable identity changes with the index; fetched previews skip.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moreOpen, index])

  const download = (pack: IconPack, selectAfter: boolean) => {
    if (downloading[pack.id]) return
    setDownloading(current => ({
      ...current,
      [pack.id]: { filesDone: 0, filesTotal: pack.glyphCount, bytesDone: 0, bytesTotal: pack.size, updating: !!index.packs[pack.id] },
    }))
    void downloadAndInstallPack(pack, index, progress =>
      setDownloading(current => ({ ...current, [pack.id]: { ...progress, updating: current[pack.id]?.updating ?? !!index.packs[pack.id] } })))
      .then(({ index, artwork }) => {
        setIndex(index)
        // Updating an inactive pack must not evict the active artwork.
        if (selectAfter) {
          registerDownloadedArtwork(pack.id, artwork)
          setIconSet(pack.id)
        } else refreshIconAppearance()
        toast.success(`${pack.name} icons installed${selectAfter ? ' and applied' : ''}.`)
      })
      .catch((error: unknown) => {
        console.warn('icon pack download failed', error)
        toast.error((error as { code?: string })?.code === 'quota'
          ? `Not enough icon storage for ${pack.name}. Delete a downloaded pack first.`
          : `Could not download ${pack.name}. Check your connection and try again.`)
      })
      .finally(() => setDownloading(current => {
        const next = { ...current }
        delete next[pack.id]
        return next
      }))
  }

  const remove = (pack: IconPack) => {
    try {
      const next = deleteInstalledPack(pack, index)
      setIndex(next)
      if (active === pack.id) setIconSet(DEFAULT_ICON_SET)
      else refreshIconAppearance()
      toast.success(`${pack.name} icons deleted.`)
    } catch (error) {
      console.warn('icon pack delete failed', error)
      toast.error(`Could not delete ${pack.name}. Try again.`)
    }
  }

  const chooseInstalled = (pack: IconPack) => {
    if (!loadInstalledPack(pack, index)) {
      toast.error(`${pack.name} icons could not be read. Delete and download the pack again to repair it.`)
      return
    }
    setIconSet(pack.id)
  }

  const packRow = (pack: IconPack) => {
    const installed = index.packs[pack.id]
    const progress = downloading[pack.id]
    const update = installed ? packUpdateAvailable(installed.version, pack) : false
    const selected = pack.id === active
    const percent = progress && progress.bytesTotal > 0
      ? Math.round((progress.bytesDone / progress.bytesTotal) * 100)
      : 0
    const subtitle = progress
      ? `${installed ? 'Updating' : 'Downloading'}… ${percent}% · ${formatPackSize(progress.bytesDone)} of ${formatPackSize(progress.bytesTotal)}`
      : installed
        ? `Installed · ${pack.subtitle}${coverageNote(pack)}${update ? ` · Update available, ${formatPackSize(pack.size)}` : ''}`
        : `${pack.subtitle}${coverageNote(pack)}`
    return <div key={pack.id} testId={`settings-icon-pack-${pack.id}`}
      style={{ display: 'flex', alignItems: 'center', gap: 12, paddingTop: 10, paddingBottom: 10,
        borderTopWidth: 1, borderColor: c.ink(0.06) }}>
      <PackPreview pack={pack} svg={installed?.preview ?? remotePreviews[pack.id] ?? null} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Label size={13} weight={selected ? 600 : 500} color={t.text} truncate>{pack.name}</Label>
          {selected && <Icon source={glyph('tick-02')} set="current" size={13} color={c.accentFg} />}
        </div>
        <Label size={12} lineHeight={16} color={t.textSecondary} truncate>{subtitle}</Label>
        {progress && <ProgressBar progress={progress} />}
      </div>
      <Label size={12} color={t.textSecondary} truncate style={{ flexShrink: 0 }}>{formatPackSize(installed?.size ?? pack.size)}</Label>
      {installed && !selected && !progress && (
        <Button variant="secondary" size="sm" testId={`settings-icon-pack-use-${pack.id}`}
          label={`Use ${pack.name} icons`} onClick={() => chooseInstalled(pack)}>Use</Button>
      )}
      {installed && update && !progress && (
        <Button variant="secondary" size="sm" testId={`settings-icon-pack-update-${pack.id}`}
          label={`Update ${pack.name} icons, ${formatPackSize(pack.size)}`}
          onClick={() => download(pack, selected)}>Update</Button>
      )}
      {installed && (
        <Button variant="ghost" size="sm" danger testId={`settings-icon-pack-delete-${pack.id}`}
          label={`Delete ${pack.name} icons`} disabled={!!progress}
          onClick={() => remove(pack)}>Delete</Button>
      )}
      {!installed && !progress && (
        <Button variant="secondary" size="sm" testId={`settings-icon-pack-download-${pack.id}`}
          label={`Download ${pack.name} icons, ${formatPackSize(pack.size)}`}
          onClick={() => download(pack, true)}>Download</Button>
      )}
    </div>
  }

  const spoken = iconPacksSpoken(DOWNLOADABLE_PACKS
    .filter(pack => downloading[pack.id])
    .map(pack => ({ name: pack.name, updating: downloading[pack.id].updating })))

  return <>
    <div testId="icon-packs-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <SectionHeading id="icons" title="Icons" accessory={<>
      <Label color={t.textSecondary} size={13} lineHeight={18}>Use Animation</Label>
      <Switch testId="settings-icon-animation" aria-label="Use Animation" checked={animate} onCheckedChange={setIconAnimation} />
    </>} />
    <PageBlock>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch', gap: 12, paddingBottom: 12 }}>
        {ICON_SETS.map(({ id, label, subtitle }) => {
          const selected = id === active
          const choose = () => setIconSet(id)
          return <div key={id} testId={`settings-icon-set-${id}`} role="button" tabIndex={0}
            aria-label={`${label} icons${id === DEFAULT_ICON_SET ? ', default' : ''}`} aria-pressed={selected}
            onClick={choose} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') choose() }}
            style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 200, minWidth: 200, padding: 14,
              borderRadius: 14, borderWidth: 1, borderColor: selected ? c.ink(0.55) : c.ink(0.08),
              backgroundColor: c.ink(selected ? 0.06 : 0.035), cursor: 'pointer',
              hover: { borderColor: c.ink(selected ? 0.6 : 0.25) },
              focusVisible: { outlineColor: c.focus, outlineWidth: 2, outlineOffset: 2 } }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, height: 64, paddingBottom: 8, pointerEvents: 'none' }}>
              {ICON_PREVIEW.map(meaning => <Icon key={meaning} source={glyph(meaning)} set={id} size={20} color={t.text} />)}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, pointerEvents: 'none' }}>
              <Label size={13} weight={selected ? 600 : 500} color={t.text} truncate>{label}</Label>
              {id === DEFAULT_ICON_SET && <Label size={12} color={t.textSecondary} truncate style={{ flexShrink: 0 }}>Default</Label>}
              <div style={{ flexGrow: 1 }} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, borderRadius: 8,
                ...(selected ? { backgroundColor: c.send.bg } : { borderWidth: 1, borderColor: c.ink(0.26) }) }}>
                {selected && <Icon source={glyph('tick-02')} set="current" size={12} color={c.send.fg} />}
              </div>
            </div>
            <Label size={12} lineHeight={16} color={t.textSecondary} truncate style={{ paddingTop: 2, pointerEvents: 'none' }}>{subtitle}</Label>
          </div>
        })}
      </div>
      {installedDownloadable.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 4 }}>
          {installedDownloadable.map(packRow)}
        </div>
      )}
      <div testId="settings-icon-packs-more" role="button" tabIndex={0}
        aria-label={`More icon packs, ${downloadable.length} downloadable`} aria-expanded={moreOpen}
        onClick={() => setMoreOpen(open => !open)}
        onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') setMoreOpen(open => !open) }}
        style={{ display: 'flex', alignItems: 'center', gap: 8, height: 44, cursor: 'pointer',
          borderTopWidth: 1, borderColor: c.ink(0.06) }}>
        <Chevron open={moreOpen} size={12} color={t.iconSecondary} />
        <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{`More icon packs · ${downloadable.length} downloadable`}</Label>
      </div>
      {moreOpen && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {downloadable.map(packRow)}
        </div>
      )}
      <Label color={t.textSecondary} size={12} lineHeight={19.2} style={{ paddingTop: 10, paddingBottom: 18 }}>
        {`Applies on this device. The six sets above ship with Koko and work offline; downloaded packs use ${formatPackSize(installedBytes(index))} of ${formatPackSize(ICON_PACK_QUOTA_BYTES)}. Provider, project, space, and file-type marks keep their own look.`}
      </Label>
    </PageBlock>
  </>
}
