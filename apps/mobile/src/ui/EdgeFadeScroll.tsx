// A height-capped scroller whose cut edges dissolve instead of hard-cutting,
// matching the desktop edge fade: each edge fades only while more content lies
// beyond it. The gradients never intercept touches, and there is no motion to
// reduce: the fade is a static ramp that follows the scroll position. A solid
// material (Reduce Transparency or Increase Contrast) swaps the ramp for a
// defined hairline at the cut, the same trade ChromeBar makes, so veiled text
// never loses contrast for a reader who asked for more of it.
import { useState, type ReactNode, type Ref } from "react";
import { ScrollView, StyleSheet, View, type ScrollViewProps, type ViewStyle } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { useTheme, type ColorToken } from "./theme";
import { useMaterial } from "./useMaterial";
import { edgeFadeState, edgeFadeTreatment } from "./edgeFadeModel";

const FADE = 24;

export function EdgeFadeScroll({
  children,
  fadeColor = "surface",
  scrollRef,
  style,
  onScroll,
  onContentSizeChange,
  onLayout,
  ...rest
}: ScrollViewProps & {
  children: ReactNode;
  /**
   * The surface behind the scroller, which the content dissolves into: a
   * theme token, or a raw hex fill for a surface whose tint is not a token
   * (a menu over blur). A translucent fill keeps its alpha at the cut edge,
   * so the fade ends in the material itself, not an opaque band over it.
   */
  fadeColor?: ColorToken | (string & {});
  scrollRef?: Ref<ScrollView>;
}) {
  const { colors } = useTheme();
  const material = useMaterial();
  const [metrics, setMetrics] = useState({ offsetY: 0, viewport: 0, content: 0 });
  const edges = edgeFadeState(metrics.offsetY, metrics.viewport, metrics.content);
  const fill = fadeColor in colors ? colors[fadeColor as ColorToken] : fadeColor;
  const base = fill.slice(0, 7);
  const alpha = fill.length === 9 ? fill.slice(7) : "FF";
  // The wrapper carries the caller's box (cap, flex, radius); the scroller
  // inside must obey the same height rules or it outgrows the cap the fade
  // is drawn on. The wrapper clips, so the ramp follows the corner radius.
  const box = StyleSheet.flatten(style) as ViewStyle | undefined;
  const cut = (top: boolean): ViewStyle => ({
    position: "absolute",
    start: 0,
    end: 0,
    ...(top ? { top: 0 } : { bottom: 0 }),
  });
  const edge = (top: boolean) =>
    edgeFadeTreatment(material.solid) === "edge" ? (
      <View
        pointerEvents="none"
        style={[cut(top), { height: 1, backgroundColor: colors.line }]}
      />
    ) : (
      <LinearGradient
        pointerEvents="none"
        colors={
          (top
            ? [`${base}${alpha}`, `${base}00`]
            : [`${base}00`, `${base}${alpha}`]) as [string, string]
        }
        style={[cut(top), { height: FADE }]}
      />
    );
  return (
    <View style={[{ position: "relative", overflow: "hidden" }, style]}>
      <ScrollView
        {...rest}
        ref={scrollRef}
        style={{
          flex: box?.flex,
          flexGrow: box?.flexGrow,
          flexShrink: box?.flexShrink,
          height: box?.height,
          minHeight: box?.minHeight,
          maxHeight: box?.maxHeight,
        }}
        scrollEventThrottle={16}
        onScroll={(event) => {
          const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
          setMetrics({ offsetY: contentOffset.y, viewport: layoutMeasurement.height, content: contentSize.height });
          onScroll?.(event);
        }}
        onLayout={(event) => {
          const height = event.nativeEvent.layout.height;
          setMetrics((m) => (m.viewport === height ? m : { ...m, viewport: height }));
          onLayout?.(event);
        }}
        onContentSizeChange={(width, height) => {
          setMetrics((m) => (m.content === height ? m : { ...m, content: height }));
          onContentSizeChange?.(width, height);
        }}
      >
        {children}
      </ScrollView>
      {edges.top ? edge(true) : null}
      {edges.bottom ? edge(false) : null}
    </View>
  );
}
