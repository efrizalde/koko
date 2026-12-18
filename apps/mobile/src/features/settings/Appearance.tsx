import { Text, View } from "react-native";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../../ui/List";
import { Icon, T } from "../../ui/primitives";
import { StepSlider } from "../../ui/StepSlider";
import { TEXT_SCALES, textScaleLabel } from "../../ui/textScale";
import { ICON_SETS } from "../../ui/iconSets";
import { space, useIconSetSetting, useMathSetting, useTextScale, useTheme, type Appearance } from "../../ui/theme";
import { useTranscriptDensity } from "../../state/transcriptDensity";
import {
  DENSITY_DESCRIPTIONS,
  DENSITY_LABELS,
  DENSITY_MODES,
} from "../../state/transcriptDensityModel";
import { useDiffDisplay } from "../../state/diffDisplay";
import type { DiffPalette } from "../../state/diffDisplayModel";
import { ToggleRow } from "./common";

export const APPEARANCE_LABELS: Record<Appearance, string> = {
  system: "Match device",
  light: "Light",
  dark: "Dark",
};

const DIFF_PALETTE_LABELS: Record<DiffPalette, string> = {
  default: "Default",
  colorblind: "Colorblind-friendly",
};

export function AppearanceSettings() {
  const { appearance, setAppearance, colors } = useTheme();
  const { diffDisplay, setDiffDisplay } = useDiffDisplay();
  const { textScale, setTextScale } = useTextScale();
  const { mathEnabled, setMathEnabled } = useMathSetting();
  const { iconSet, setIconSet } = useIconSetSetting();
  const { density, setDensity } = useTranscriptDensity();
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
      <SectionHeader title="Icons" inset />
      <InsetGroup>
        {ICON_SETS.map((set) => (
          <ListRow
            key={set.id}
            title={set.label}
            subtitle={set.subtitle}
            leading={<Icon name="house" size={24} set={set.id} />}
            checked={set.id === iconSet}
            onPress={() => setIconSet(set.id)}
          />
        ))}
      </InsetGroup>
      <SectionFooter inset>
        Applies everywhere on this phone as soon as you pick it. The Koko mark, provider marks and space logos stay as they are.
      </SectionFooter>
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
    </>
  );
}
