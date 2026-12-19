// A height-capped scroller whose cut edges dissolve instead of hard-cutting,
// matching the desktop edge fade: each edge fades only while more content lies
// beyond it. The gradients never intercept touches, and there is no motion to
// reduce: the fade is a static ramp that follows the scroll position.
import { useState, type ReactNode, type Ref } from "react";
import { ScrollView, View, type ScrollViewProps, type ViewStyle } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { useTheme, type ColorToken } from "./theme";
import { edgeFadeState } from "./edgeFadeModel";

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
  const [metrics, setMetrics] = useState({ offsetY: 0, viewport: 0, content: 0 });
  const edges = edgeFadeState(metrics.offsetY, metrics.viewport, metrics.content);
  const fill = fadeColor in colors ? colors[fadeColor as ColorToken] : fadeColor;
  const base = fill.slice(0, 7);
  const alpha = fill.length === 9 ? fill.slice(7) : "FF";
  const ramp = (top: boolean): ViewStyle => ({
    position: "absolute",
    start: 0,
    end: 0,
    height: FADE,
    ...(top ? { top: 0 } : { bottom: 0 }),
  });
  return (
    <View style={[{ position: "relative" }, style]}>
      <ScrollView
        {...rest}
        ref={scrollRef}
        style={{ maxHeight: (style as ViewStyle | undefined)?.maxHeight }}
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
      {edges.top ? (
        <LinearGradient
          pointerEvents="none"
          colors={[`${base}${alpha}`, `${base}00`] as [string, string]}
          style={ramp(true)}
        />
      ) : null}
      {edges.bottom ? (
        <LinearGradient
          pointerEvents="none"
          colors={[`${base}00`, `${base}${alpha}`] as [string, string]}
          style={ramp(false)}
        />
      ) : null}
    </View>
  );
}
