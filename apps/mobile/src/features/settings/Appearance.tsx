import { HomeStylePicker } from "./HomeStylePicker";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { Segmented } from "../../ui/Segmented";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../../ui/List";
import { Toggle } from "../../ui/Toggle";
import { Icon, IconButton, T, Tap } from "../../ui/primitives";
import { StepSlider } from "../../ui/StepSlider";
import { TEXT_SCALES, textScaleLabel } from "../../ui/textScale";
import { iconSetPreviews } from "../../ui/iconArtwork/previews";
import {
  DEFAULT_ICON_PACK,
  DOWNLOADABLE_PACKS,
  ICON_PACK_QUOTA_BYTES,
  PREDOWNLOADED_PACKS,
  formatPackSize,
  installedBytes,
  packUpdateAvailable,
  type IconPack,
  type PackDownloadProgress,
} from "../../ui/iconPacks.ts";
import {
  deleteInstalledPack,
  downloadAndInstallPack,
  fetchPackPreview,
} from "../../ui/iconPackStore";
import { showToast } from "../../ui/Toast";
import { space, useIconSetSetting, useMathSetting, useTextScale, useTheme, type Appearance } from "../../ui/theme";
import { useTranscriptDensity } from "../../state/transcriptDensity";
import {
  DENSITY_DESCRIPTIONS,
  DENSITY_LABELS,
  DENSITY_MODES,
} from "../../state/transcriptDensityModel";
import { useDiffDisplay } from "../../state/diffDisplay";
import { useSpokenStatus, type SpokenStatusLevel } from "../../state/turnAnnounce";
import { SPOKEN_STATUS_LEVELS } from "../../state/turnAnnounceModel";
import type { DiffPalette } from "../../state/diffDisplayModel";
import { MATERIAL_MODES } from "../../ui/materialModel";
import { useMaterial } from "../../ui/useMaterial";
import { ToggleRow } from "./common";
import { useOwnBubbleColor } from "../../state/ownBubbleColor";
import {
  OWN_BUBBLE_PRESETS,
  ownBubbleFill,
} from "../../../../../packages/koko-client/src/ownBubbleColor";

export const APPEARANCE_LABELS: Record<Appearance, string> = {
  system: "Match device",
  light: "Light",
  dark: "Dark",
};

const DIFF_PALETTE_LABELS: Record<DiffPalette, string> = {
  default: "Default",
  colorblind: "Colorblind-friendly",
};

const SPOKEN_STATUS_LABELS: Record<SpokenStatusLevel, string> = {
  off: "Off",
  status: "Status",
  messages: "Messages",
  everything: "Everything",
};

const SPOKEN_STATUS_DESCRIPTIONS: Record<SpokenStatusLevel, string> = {
  off: "Nothing is spoken to a screen reader.",
  status:
    "A screen reader hears started, needs approval or input, finished, and failed, including background threads.",
  messages: "Status, plus agent messages as they complete. The final reply is not read.",
  everything: "Status and messages, plus the current step.",
};

/** House-glyph preview for one pack; Native and unfetched packs draw the platform house. */
function PackPreview({ pack, svg }: { pack: IconPack; svg: string | null }) {
  const { colors } = useTheme();
  if (!svg) return <Icon name="house" size={24} set="current" color={colors.secondary} />;
  const xml = svg.replaceAll("currentColor", pack.tintable ? colors.secondary : colors.ink);
  return (
    <View accessible={false} style={{ width: 24, height: 24 }}>
      <SvgXml xml={xml} width={24} height={24} />
    </View>
  );
}

function coverageNote(pack: IconPack): string {
  return pack.glyphCount < 216
    ? ` · ${pack.glyphCount} of 216 glyphs, the rest Anime`
    : "";
}

export function AppearanceSettings() {
  const material = useMaterial();
  const { appearance, setAppearance, colors } = useTheme();
  const { diffDisplay, setDiffDisplay } = useDiffDisplay();
  const { spokenStatus, setSpokenStatus } = useSpokenStatus();
  const { textScale, setTextScale } = useTextScale();
  const { mathEnabled, setMathEnabled } = useMathSetting();
  const { iconSet, setIconSet, installedIndex, setInstalledIndex, iconAnimation, setIconAnimation } = useIconSetSetting();
  const { density, setDensity } = useTranscriptDensity();
  const { color: ownColor, setColor: setOwnColor } = useOwnBubbleColor();
  const [moreOpen, setMoreOpen] = useState(false);
  const [downloading, setDownloading] = useState<Record<string, PackDownloadProgress>>({});
  const [remotePreviews, setRemotePreviews] = useState<Record<string, string | null>>({});

  const installedDownloadable = DOWNLOADABLE_PACKS.filter(
    (pack) => installedIndex.packs[pack.id],
  );
  const downloadable = DOWNLOADABLE_PACKS.filter((pack) => !installedIndex.packs[pack.id]);

  // Previews for packs that are not installed are fetched only while the
  // list is open, one small house glyph each, and kept in memory only.
  useEffect(() => {
    if (!moreOpen) return;
    let live = true;
    void (async () => {
      for (const pack of downloadable) {
        if (!live) return;
        if (remotePreviews[pack.id] !== undefined) continue;
        const preview = await fetchPackPreview(pack);
        if (live) setRemotePreviews((current) => ({ ...current, [pack.id]: preview }));
      }
    })();
    return () => {
      live = false;
    };
    // downloadable identity changes with the index; previews already
    // fetched are skipped by the check inside.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moreOpen, installedIndex]);

  const download = (pack: IconPack, selectAfter: boolean) => {
    if (downloading[pack.id]) return;
    setDownloading((current) => ({
      ...current,
      [pack.id]: { filesDone: 0, filesTotal: pack.glyphCount, bytesDone: 0, bytesTotal: pack.size },
    }));
    void downloadAndInstallPack(pack, installedIndex, (progress) =>
      setDownloading((current) => ({ ...current, [pack.id]: progress })),
    )
      .then((next) => {
        setInstalledIndex(next);
        if (selectAfter) setIconSet(pack.id, next);
        showToast(`${pack.name} icons installed${selectAfter ? " and applied" : ""}.`);
      })
      .catch((error: unknown) =>
        showToast(error instanceof Error ? error.message : `Could not download ${pack.name}.`),
      )
      .finally(() =>
        setDownloading((current) => {
          const next = { ...current };
          delete next[pack.id];
          return next;
        }),
      );
  };

  const remove = (pack: IconPack) => {
    try {
      const next = deleteInstalledPack(pack, installedIndex);
      setInstalledIndex(next);
      if (iconSet === pack.id) setIconSet(DEFAULT_ICON_PACK, next);
      showToast(`${pack.name} icons deleted.`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : `Could not delete ${pack.name}.`);
    }
  };

  const progressBar = (progress: PackDownloadProgress) => {
    const fraction = progress.bytesTotal > 0
      ? Math.min(1, progress.bytesDone / progress.bytesTotal)
      : 0;
    return (
      <View
        accessible={false}
        style={{ height: 3, borderRadius: 2, backgroundColor: colors.raised, overflow: "hidden", marginTop: 2 }}
      >
        <View style={{ height: 3, width: `${Math.round(fraction * 100)}%`, backgroundColor: colors.accent }} />
      </View>
    );
  };

  const installedRow = (pack: IconPack) => {
    const installed = installedIndex.packs[pack.id];
    const progress = downloading[pack.id];
    const update = installed ? packUpdateAvailable(installed.version, pack, installed.sha256) : false;
    const percent = progress && progress.bytesTotal > 0
      ? Math.round((progress.bytesDone / progress.bytesTotal) * 100)
      : 0;
    // No "Installed" prefix and no size meta at the right edge: being in
    // this group above "More icon packs" already says installed, the size
    // rides in the subtitle, and an available update (the one transient
    // fact) replaces the static coverage note so it truncates last.
    const subtitle = progress
      ? `Updating… ${percent}% · ${formatPackSize(progress.bytesDone)} of ${formatPackSize(progress.bytesTotal)}`
      : update
        ? `${pack.subtitle} · Update available, ${formatPackSize(pack.size)}`
        : `${pack.subtitle}${coverageNote(pack)} · ${formatPackSize(installed?.size ?? pack.size)}`;
    return (
      <ListRow
        key={pack.id}
        title={pack.name}
        subtitle={subtitle}
        subtitleLines={2}
        leading={<PackPreview pack={pack} svg={installed?.preview ?? null} />}
        checked={pack.id === iconSet}
        chips={progress ? progressBar(progress) : undefined}
        trailing={
          // The trailing controls own the right edge alone: the size rides
          // in the subtitle, so no text competes with the checkmark or the
          // delete target, and this cluster never shrinks into the text.
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
            {pack.id === iconSet ? (
              <Icon name="checkmark" size={17} color={colors.accent} />
            ) : null}
            {update && !progress ? (
              <IconButton
                name="arrow.down.circle"
                label={`Update ${pack.name} icons, ${formatPackSize(pack.size)}`}
                color={colors.accent}
                size={20}
                onPress={() => download(pack, pack.id === iconSet)}
              />
            ) : null}
            <IconButton
              name="trash"
              label={`Delete ${pack.name} icons`}
              color={colors.secondary}
              size={18}
              disabled={!!progress}
              onPress={() => remove(pack)}
            />
          </View>
        }
        onPress={() => setIconSet(pack.id)}
      />
    );
  };

  // The end marks stay one size, so the control itself never moves under the finger.
  const mark = (fontSize: number) => (
    <Text allowFontScaling={false} style={{ fontSize, fontWeight: "500", color: colors.secondary, width: 22, textAlign: "center" }}>
      A
    </Text>
  );
  return (
    <>
      <SectionHeader title="Appearance" inset first />
      <InsetGroup>
        {(["system", "light", "dark"] as const).map((value) => (
          <ListRow
            key={value}
            title={APPEARANCE_LABELS[value]}
            checked={value === appearance}
            onPress={() => setAppearance(value)}
          />
        ))}
      </InsetGroup>
      {appearance === "system" ? (
        <SectionFooter inset>Follows your device's light or dark setting.</SectionFooter>
      ) : null}
      <HomeStylePicker />
      <SectionHeader title="Surface effects" inset />
      <InsetGroup>
        {MATERIAL_MODES.map(mode => (
          <ListRow
            key={mode}
            title={{ adaptive: "Adaptive Glass", native: "Native Glass", frosted: "Frosted", solid: "Solid" }[mode]}
            subtitle={{
              adaptive: "Lightweight edges and blur on supported overlays",
              native: "Live blur behind navigation and New thread on iOS and Android 12+. May slow scrolling.",
              frosted: "Translucent tint without blur",
              solid: "Opaque controls for the best performance",
            }[mode]}
            checked={material.mode === mode}
            onPress={() => material.setMode(mode)}
          />
        ))}
      </InsetGroup>
      {!material.solid && (
        <>
          <SectionHeader title="Glass thickness" inset />
          <Segmented compact label="Glass thickness" value={String(material.level)}
            onChange={value => material.setLevel(Number(value))}
            options={["Clear", "Light", "Medium", "Thick"].map((label, i) => ({ label, value: String(i) }))} />
        </>
      )}
      {material.edge && (
        <SectionFooter inset>Device accessibility settings keep surfaces solid.</SectionFooter>
      )}
      <SectionHeader
        title="Icons"
        inset
        accessory={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1 }}>
            <T variant="footnote" tone="secondary" style={{ flexShrink: 1 }}>Use Animation</T>
            <Toggle
              accessibilityLabel="Use Animation"
              testID="settings-icon-animation"
              value={iconAnimation}
              onValueChange={setIconAnimation}
            />
          </View>
        }
      />
      <InsetGroup>
        {PREDOWNLOADED_PACKS.map((pack) => (
          <ListRow
            key={pack.id}
            title={pack.id === DEFAULT_ICON_PACK ? `${pack.name} (Default)` : pack.name}
            subtitle={`${pack.subtitle}${coverageNote(pack)}`}
            leading={<PackPreview pack={pack} svg={iconSetPreviews[pack.id] ?? null} />}
            checked={pack.id === iconSet}
            onPress={() => setIconSet(pack.id)}
          />
        ))}
        {installedDownloadable.map(installedRow)}
      </InsetGroup>
      <SectionFooter inset>
        Applies everywhere on this phone as soon as you pick it. The six sets above ship with Koko and work offline. The Koko mark, provider marks and space logos stay as they are.
      </SectionFooter>
      <SectionHeader
        title="More icon packs"
        count={downloadable.length}
        inset
        open={moreOpen}
        onToggle={() => setMoreOpen((open) => !open)}
      />
      {moreOpen ? (
        <>
          <InsetGroup>
            {downloadable.map((pack) => {
              const progress = downloading[pack.id];
              const percent = progress && progress.bytesTotal > 0
                ? Math.round((progress.bytesDone / progress.bytesTotal) * 100)
                : 0;
              return (
                <ListRow
                  key={pack.id}
                  title={pack.name}
                  subtitle={
                    progress
                      ? `Downloading… ${percent}% · ${formatPackSize(progress.bytesDone)} of ${formatPackSize(progress.bytesTotal)}`
                      : `${pack.subtitle}${coverageNote(pack)}`
                  }
                  subtitleLines={2}
                  leading={<PackPreview pack={pack} svg={remotePreviews[pack.id] ?? null} />}
                  chips={progress ? progressBar(progress) : undefined}
                  disabled={!!progress}
                  label={
                    progress
                      ? `${pack.name}, downloading, ${percent} percent`
                      : `Download ${pack.name} icons, ${formatPackSize(pack.size)}`
                  }
                  trailing={
                    progress ? (
                      <T variant="subhead" tone="secondary" numberOfLines={1} style={{ fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                        {`${percent}%`}
                      </T>
                    ) : (
                      <T variant="subhead" tone="accent" numberOfLines={1} style={{ fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                        {`Download · ${formatPackSize(pack.size)}`}
                      </T>
                    )
                  }
                  onPress={() => download(pack, true)}
                />
              );
            })}
          </InsetGroup>
          <SectionFooter inset>
            {`Packs download only the glyphs Koko uses, from the pinned upstream packages, and are checked against their published checksum before they install. A failed download changes nothing. Downloaded packs use ${formatPackSize(installedBytes(installedIndex))} of ${formatPackSize(ICON_PACK_QUOTA_BYTES)} on this phone. Artwork is MIT licensed; notices are in the app's third-party notices.`}
          </SectionFooter>
        </>
      ) : null}
      <SectionHeader title="Text size" inset />
      <InsetGroup>
        <View style={{ padding: space.lg, gap: space.md }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.md }}>
            <T variant="prose" style={{ flex: 1 }}>
              The quick reply looks like this.
            </T>
            <T variant="footnote" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
              {textScaleLabel(textScale)}
            </T>
          </View>
          <StepSlider
            label="Text size"
            steps={TEXT_SCALES.length}
            index={TEXT_SCALES.indexOf(textScale)}
            valueText={textScaleLabel(textScale)}
            onChange={(index) => setTextScale(TEXT_SCALES[index]!)}
            leading={mark(13)}
            trailing={mark(21)}
          />
        </View>
      </InsetGroup>
      <SectionFooter inset>
        Applies to conversations, lists and menus on this phone, on top of your device's text size.
      </SectionFooter>
      <SectionHeader title="Math" inset />
      <InsetGroup>
        <ToggleRow
          title="Typeset math"
          subtitle="Render formulas in replies and Markdown previews as math. Off shows the TeX source as plain text."
          value={mathEnabled}
          onChange={setMathEnabled}
        />
      </InsetGroup>
      <SectionHeader title="Transcript" inset />
      <InsetGroup>
        {DENSITY_MODES.map((value) => (
          <ListRow
            key={value}
            title={DENSITY_LABELS[value]}
            checked={value === density}
            onPress={() => setDensity(value)}
          />
        ))}
      </InsetGroup>
      <SectionFooter inset>
        {`${DENSITY_DESCRIPTIONS[density]} Approvals, questions, and errors always show. Applies on this phone only.`}
      </SectionFooter>
      <SectionHeader title="Your message color" inset />
      <InsetGroup>
        <View style={{ flexDirection: "row", paddingHorizontal: space.sm, paddingVertical: space.md, gap: space.xs }}>
          {OWN_BUBBLE_PRESETS.map((preset) => {
            const selected = preset.hex === ownColor;
            const fill = ownBubbleFill(preset.hex, colors.ink, colors.raised);
            return (
              <Tap
                key={preset.id}
                role="radio"
                checked={selected}
                label={`${preset.label} message color`}
                onPress={() => setOwnColor(preset.hex)}
                style={{ flex: 1, minWidth: 0, minHeight: 56, alignItems: "center", gap: 4 }}
              >
                <View
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 15,
                    backgroundColor: fill,
                    borderWidth: selected ? 2 : 1,
                    borderColor: selected ? colors.accent : colors.line,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {selected ? <Icon name="checkmark" size={14} color={colors.ink} /> : null}
                </View>
                <T
                  variant="caption"
                  tone={selected ? "ink" : "secondary"}
                  numberOfLines={1}
                  // At larger text sizes the longest names shrink to their column rather than wrapping.
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                >
                  {preset.label}
                </T>
              </Tap>
            );
          })}
        </View>
      </InsetGroup>
      <SectionFooter inset>
        Tints only the bubbles of messages you send, on this phone. Colors soften so your text stays readable in light and dark.
      </SectionFooter>
      <SectionHeader title="Diffs" inset />
      <InsetGroup>
        {(["default", "colorblind"] as const).map((value) => (
          <ListRow
            key={value}
            title={DIFF_PALETTE_LABELS[value]}
            subtitle={value === "colorblind" ? "Blue additions, vermillion removals, marked at the edge" : undefined}
            checked={value === diffDisplay.palette}
            onPress={() => setDiffDisplay({ palette: value })}
          />
        ))}
        <ToggleRow
          title="Hide whitespace-only changes"
          value={diffDisplay.hideWhitespace}
          onChange={(value) => setDiffDisplay({ hideWhitespace: value })}
        />
      </InsetGroup>
      <SectionFooter inset>
        Applies to diffs on this phone as soon as you change it, without reloading them.
      </SectionFooter>
      <SectionHeader title="Spoken status" inset />
      <InsetGroup>
        {SPOKEN_STATUS_LEVELS.map((value) => (
          <ListRow
            key={value}
            title={SPOKEN_STATUS_LABELS[value]}
            checked={value === spokenStatus}
            onPress={() => setSpokenStatus(value)}
          />
        ))}
      </InsetGroup>
      <SectionFooter inset>
        {`${SPOKEN_STATUS_DESCRIPTIONS[spokenStatus]} Applies on this phone only. Silent without a screen reader.`}
      </SectionFooter>
    </>
  );
}
