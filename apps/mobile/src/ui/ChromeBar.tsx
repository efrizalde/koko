// ChromeBar: the contract for floating top and bottom chrome on custom screens
// (the thread screen first). A bar owns its material, pads the safe area,
// measures itself and publishes its height, so the list underneath insets its
// content instead of guessing. Content scrolls under the material only;
// interactive chrome always sits on it.
//
// The material hugs the screen edge like iOS 26's scroll edge effect: it is
// solid only at the very edge (the home indicator / status bar area) and
// dissolves gradually across the rest of the bar, so it is densest where the
// screen ends and content fades into it instead of hitting a block.
//   bottom   clear at the bar's top edge, a long eased ramp across the bar,
//            solid only over the bottom safe area.
//   top      solid over the status bar, a long eased ramp across the header,
//            dissolving TOP_FADE (20 pt) below it.
//   iOS      system chrome blur + `chrome` tint through that mask. The top
//            bar's material fades in over the first 8 pt of scroll, on the
//            UI thread.
//   Android  `background` through the same ramp (no blur to sample).
//   Either platform, Reduce Transparency or Increase Contrast (see
//   `useMaterial`) replaces the ramp with a solid fill and a defined edge at
//   the bar's inner boundary; layout and hit targets do not move.
import MaskedView from "@react-native-masked-view/masked-view";
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react";
import {
  Dimensions,
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  interpolate,
  useAnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "./theme";
import { useMaterial } from "./useMaterial";

/** The least a bottom bar's ramp runs, when the bar itself is short. */
export const EDGE_FADE = 48;
/** How far below a top bar its material keeps dissolving. */
export const TOP_FADE = 20;
// Eased ramp (ease-in on density): long and nearly clear at the start, so text
// is barely veiled until close to the edge.
const RAMP_STOPS = [0, 0.3, 0.6, 0.85, 1] as const;
const RAMP_ALPHA = ["00", "14", "4D", "B3", "FF"] as const;

/**
 * Leading space the iPadOS window controls (● ● ●) take in a custom header.
 * Native stack headers handle this themselves. Until a native module can read
 * the corner-adaptive margins, a windowed iPad (window narrower than the
 * screen) reserves 78 pt (ux-thread H11).
 */
export function useWindowControlsInset() {
  const { width } = useWindowDimensions();
  if (Platform.OS !== "ios" || !Platform.isPad) return 0;
  return width < Dimensions.get("screen").width - 1 ? 78 : 0;
}

type Heights = { top: number; bottom: number };
const ChromeContext = createContext<{
  heights: Heights;
  publish: (edge: keyof Heights, height: number) => void;
}>({ heights: { top: 0, bottom: 0 }, publish: () => {} });

/** Wrap a screen that uses ChromeBars; lists read the heights with `useChromeInsets`. */
export function ChromeProvider({ children }: PropsWithChildren) {
  const [heights, setHeights] = useState<Heights>({ top: 0, bottom: 0 });
  const publish = useCallback((edge: keyof Heights, height: number) => {
    const rounded = Math.round(height);
    setHeights((old) => (old[edge] === rounded ? old : { ...old, [edge]: rounded }));
  }, []);
  const value = useMemo(() => ({ heights, publish }), [heights, publish]);
  return <ChromeContext.Provider value={value}>{children}</ChromeContext.Provider>;
}

/**
 * The measured bar heights (safe areas included). Use them as the list's
 * content inset; when a bar grows (a status strip appears), adjust the list by
 * the delta in the same frame rather than animating the list.
 */
export function useChromeInsets() {
  return useContext(ChromeContext).heights;
}

export function ChromeBar({
  edge,
  scrollY,
  tone = "background",
  floatingControls = false,
  avoidWindowControls = true,
  safeArea = true,
  style,
  children,
}: PropsWithChildren<{
  edge: "top" | "bottom";
  /** The list's scroll offset: the top bar reveals its material over the first 8 pt. */
  scrollY?: SharedValue<number>;
  /** The page colour the material dissolves into (`grouped` on settings-style pages). */
  tone?: "background" | "grouped";
  /** Floating controls supply their own solid plates. Keep the gaps open for the transcript. */
  floatingControls?: boolean;
  /** Top bars on iPad keep clear of the window controls. */
  avoidWindowControls?: boolean;
  /** Pad the screen's safe area (off for bars inside a smaller frame). */
  safeArea?: boolean;
  style?: StyleProp<ViewStyle>;
}>) {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const materialPref = useMaterial();
  const windowControls = useWindowControlsInset();
  const { publish } = useContext(ChromeContext);
  const top = edge === "top";
  const reveal = useAnimatedStyle(() => {
    if (!top || !scrollY) return { opacity: 1 };
    return { opacity: interpolate(scrollY.get(), [0, 8], [0, 1], "clamp") };
  });
  const ios = Platform.OS === "ios";
  const fill =
    ios && materialPref.blur ? (
      <>
        <BlurView
          intensity={80}
          tint={dark ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
          style={StyleSheet.absoluteFill}
        />
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.chrome }]} />
      </>
    ) : null;
  // One mask for both platforms: solid only over the safe area at the screen's
  // edge, an eased ramp across the rest of the bar (inside a bottom bar; across
  // and just past a top bar).
  const edgeInset = safeArea ? (top ? insets.top : insets.bottom) : 0;
  const ramp = (color: string) => (
    <LinearGradient
      colors={RAMP_ALPHA.map((alpha) => `${color}${alpha}`) as unknown as [string, string, ...string[]]}
      locations={RAMP_STOPS as unknown as [number, number, ...number[]]}
      start={{ x: 0, y: top ? 1 : 0 }}
      end={{ x: 0, y: top ? 0 : 1 }}
      style={{ flex: 1, minHeight: top ? undefined : EDGE_FADE }}
    />
  );
  const shape = (color: string) => (
    <View style={{ flex: 1 }}>
      {top && <View style={{ height: edgeInset, backgroundColor: color }} />}
      {ramp(color)}
      {!top && <View style={{ height: edgeInset, backgroundColor: color }} />}
    </View>
  );
  const region = {
    position: "absolute" as const,
    start: 0,
    end: 0,
    top: 0,
    bottom: top ? -TOP_FADE : 0,
  };
  // A solid fill stops at the bar's own boundary: the ramp region reaches
  // TOP_FADE past a top bar only so the material can dissolve there, and an
  // opaque strip would cover content the list insets do not account for.
  const material = floatingControls && !top && materialPref.solid && !materialPref.edge ? (
    <View style={{ ...region, top: undefined, height: edgeInset, backgroundColor: colors[tone] }} />
  ) : materialPref.solid ? (
    <View pointerEvents="none" style={{ ...region, bottom: 0 }}>
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors[tone] }]} />
      {materialPref.edge && (
        <View
          style={{
            position: "absolute",
            start: 0,
            end: 0,
            height: 1,
            ...(top ? { bottom: 0 } : { top: 0 }),
            backgroundColor: colors.muted,
          }}
        />
      )}
    </View>
  ) : fill ? (
    <MaskedView pointerEvents="none" style={region} maskElement={shape("#000000")}>
      {fill}
    </MaskedView>
  ) : (
    <View pointerEvents="none" style={region}>
      {shape(colors[tone].slice(0, 7))}
    </View>
  );
  return (
    <View
      pointerEvents="box-none"
      onLayout={(e) => publish(edge, e.nativeEvent.layout.height)}
      style={[
        {
          position: "absolute",
          start: 0,
          end: 0,
          [edge]: 0,
          paddingTop: top && safeArea ? insets.top : 0,
          paddingBottom: !top && safeArea ? insets.bottom : 0,
          paddingStart: top && avoidWindowControls ? windowControls : 0,
        },
        style,
      ]}
    >
      {/* Top bars start clear and fill as content scrolls under them. A solid
          material is present from the start: fading it in would put text
          over moving content for the users who asked for solid surfaces. */}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, top && !materialPref.solid ? reveal : null]}
      >
        {material}
      </Animated.View>
      {children}
    </View>
  );
}
