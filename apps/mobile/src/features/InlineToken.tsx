import { Fragment } from "react";
import { Text, View } from "react-native";
import type { InlineRun, InlineTokenKind } from "../state/inlineMessage";
import { Icon, type IconName } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import { FindText } from "../ui/FindHighlight";

/**
 * The glyph each token kind leads with. The names match the composer's
 * suggestion rows, so a token reads as the thing the picker offered: a skill
 * keeps its sparkles, a plugin its puzzle piece, a thread its bubble.
 */
const TOKEN_ICONS: Record<InlineTokenKind, IconName> = {
  skill: "sparkles",
  plugin: "puzzlepiece.extension",
  computer: "laptopcomputer",
  browser: "macwindow",
  pal: "person.crop.circle",
  thread: "text.bubble",
  note: "doc.text",
  task: "checklist",
  project: "folder",
  folder: "folder",
  model: "cpu",
  pull: "arrow.triangle.pull",
  file: "doc.plaintext",
  photo: "photo",
  document: "doc",
  audio: "waveform",
  secret: "key",
  anchor: "target",
};

/**
 * A token's leading glyph, drawn inline in a text paragraph. The box is the
 * glyph plus its gap to the label; in the Android composer overlay the box
 * is sized to the measured marker width instead, so the painted label lands
 * exactly where the native editor's caret expects it.
 */
export function TokenGlyph({
  kind,
  size = 14,
  boxWidth,
}: {
  kind: InlineTokenKind;
  size?: number;
  boxWidth?: number;
}) {
  const { colors } = useTheme();
  const width = boxWidth ?? size + 4;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width,
        height: size + 3,
        justifyContent: "center",
        alignItems: boxWidth === undefined ? "flex-start" : "center",
      }}
    >
      <Icon
        name={TOKEN_ICONS[kind]}
        size={boxWidth === undefined ? size : Math.min(size, boxWidth)}
        color={colors.accent}
      />
    </View>
  );
}

/**
 * A sent message's runs: plain text, and tokens as a glyph plus accent
 * weight-500 label with no tinted block, in place in the sentence.
 */
export function InlineRuns({ runs }: { runs: readonly InlineRun[] }) {
  const { colors } = useTheme();
  return (
    <>
      {runs.map((run, index) =>
        run.highlighted && run.kind ? (
          <Fragment key={index}>
            <TokenGlyph kind={run.kind} />
            <Text style={{ color: colors.accent, fontWeight: "500" }}>
              {run.label ?? run.text}
            </Text>
          </Fragment>
        ) : (
          <Text
            key={index}
            style={
              run.highlighted
                ? { color: colors.accent, fontWeight: "500" }
                : undefined
            }
          >
            <FindText text={run.text} />
          </Text>
        ),
      )}
    </>
  );
}
