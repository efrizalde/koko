// SVG fences in answers (#338): the fence is parsed and rebuilt from a whitelist in the shared
// client (`svgFence.ts`), so what reaches react-native-svg is plain shapes with no scripts, links,
// or external references. A fence that cannot be drawn stays its code block with a plain note;
// fixed-color artwork keeps its colors on a light canvas in dark mode.
import * as Clipboard from "expo-clipboard";
import { Component, memo, useMemo, useState, type ReactNode } from "react";
import { Modal, Pressable, View, useWindowDimensions } from "react-native";
import { SvgXml } from "react-native-svg";
import { renderSvgFence } from "../../../../packages/koko-client/src/svgFence";
import { IconButton, T, Tap } from "./primitives";
import { radius, space, useTheme } from "./theme";

const MAX_HEIGHT = 384;

/** react-native-svg can still refuse markup our parser accepted; that picture falls back to source. */
class PictureBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function noteFor(result: ReturnType<typeof renderSvgFence>): string | null {
  if (result.kind === "picture")
    return result.picture.notes.length ? `Simplified for safe display: ${result.picture.notes.join(", ")}.` : null;
  if (result.reason === "oversized") return "Too large to draw safely. Showing the source.";
  if (result.reason === "empty") return "Nothing drawable was found in this SVG. Showing the source.";
  return "This SVG couldn't be drawn safely. Showing the source.";
}

/** `code` is the source as a code block (Markdown's `Code`), shown on request and on failure. */
export const SvgBlock = memo(function SvgBlock({ source, code: sourceBlock }: { source: string; code: ReactNode }) {
  const { colors, dark } = useTheme();
  const [showSource, setShowSource] = useState(false);
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(0);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const result = useMemo(() => renderSvgFence(source, dark, colors.ink), [source, dark, colors.ink]);
  const note = noteFor(result);
  if (result.kind !== "picture" || showSource)
    return (
      <View style={{ gap: space.xs }}>
        {sourceBlock}
        {result.kind === "picture" ? (
          <Tap label="Show picture" onPress={() => setShowSource(false)} style={{ alignSelf: "flex-start", minHeight: 36, justifyContent: "center" }}>
            <T variant="footnote" tone="accent">
              Show picture
            </T>
          </Tap>
        ) : null}
        {note ? (
          <T variant="footnote" tone="secondary">
            {note}
          </T>
        ) : null}
      </View>
    );
  const { picture } = result;
  const inner = Math.max(40, width - 2 * space.md);
  const displayWidth = Math.min(inner, picture.width, (MAX_HEIGHT * picture.width) / picture.height);
  const displayHeight = (displayWidth * picture.height) / picture.width;
  const lightCanvas = dark && !picture.themeFollowing;
  const room = { width: windowWidth - 48, height: windowHeight - 160 };
  const bigScale = Math.min(room.width / picture.width, room.height / picture.height, 3);
  return (
    <View style={{ gap: space.xs }}>
      <View
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={{ borderRadius: radius.md, borderCurve: "continuous", backgroundColor: colors.code, padding: space.md, overflow: "hidden", alignItems: "center" }}
      >
        <PictureBoundary fallback={sourceBlock}>
          <Pressable accessibilityLabel="Open picture" accessibilityRole="button" onPress={() => setOpen(true)}>
            <View style={lightCanvas ? { backgroundColor: "#ffffff", borderRadius: 6, overflow: "hidden" } : undefined}>
              <SvgXml xml={picture.svg} width={displayWidth} height={displayHeight} />
            </View>
          </Pressable>
        </PictureBoundary>
      </View>
      <View style={{ flexDirection: "row", gap: space.md }}>
        <Tap label="Show SVG source" onPress={() => setShowSource(true)} style={{ minHeight: 36, justifyContent: "center" }}>
          <T variant="footnote" tone="accent">
            Show source
          </T>
        </Tap>
        <Tap label="Copy SVG" onPress={() => void Clipboard.setStringAsync(source)} style={{ minHeight: 36, justifyContent: "center" }}>
          <T variant="footnote" tone="accent">
            Copy SVG
          </T>
        </Tap>
      </View>
      {note ? (
        <T variant="footnote" tone="secondary">
          {note}
        </T>
      ) : null}
      <Modal visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1, backgroundColor: colors.background, alignItems: "center", justifyContent: "center", padding: 24 }}>
          <View style={lightCanvas ? { backgroundColor: "#ffffff", borderRadius: 8, overflow: "hidden" } : undefined}>
            <SvgXml xml={picture.svg} width={picture.width * bigScale} height={picture.height * bigScale} />
          </View>
          <View style={{ position: "absolute", top: 48, right: 16 }}>
            <IconButton name="xmark" label="Close picture" onPress={() => setOpen(false)} />
          </View>
        </View>
      </Modal>
    </View>
  );
});
