import { useEffect, useMemo, type PropsWithChildren } from "react";
import { PixelRatio, Platform, RefreshControl, View, type RefreshControlProps } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  withDelay,
  withRepeat,
  withTiming,
  useReducedMotion,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import Svg, { Path } from "react-native-svg";
import { useLoadingMotion } from "./MagicLoading";
import { frames, grid, stages, steps, track } from "./refreshPixels";
import { useTheme } from "./theme";

const PixelPath = Animated.createAnimatedComponent(Path);
const threshold = 48;

function PixelRefresh({ refreshing, pull }: { refreshing: boolean; pull?: SharedValue<number> }) {
  const { colors } = useTheme();
  const moving = useLoadingMotion();
  const phase = useSharedValue(0);
  const rotation = useSharedValue(0);
  const density = PixelRatio.get();
  const size = grid * Math.max(1, Math.round(22 * density / grid)) / density;

  useEffect(() => {
    if (!moving || !refreshing) return;
    const duration = pull ? 170 : 340;
    if (pull) phase.set(5);
    phase.set(withTiming(stages, { duration, easing: Easing.linear }));
    rotation.set(withDelay(duration, withRepeat(
      withTiming(steps, { duration: 1000, easing: Easing.linear }), -1,
    )));
    return () => {
      cancelAnimation(phase);
      cancelAnimation(rotation);
      rotation.set(0);
      phase.set(0);
    };
  }, [moving, refreshing, pull, phase, rotation]);

  // Follow both directions before release. The native control only reports
  // the release, so it plays the complete transition from frame zero.
  const frame = useDerivedValue(() => {
    if (!moving) return refreshing ? stages : 0;
    if (refreshing) {
      const stage = Math.max(pull ? 5 : 0, Math.floor(phase.get()));
      return stage + Math.floor(rotation.get()) % steps;
    }
    return Math.round(Math.min(1, Math.max(0, ((pull?.get() ?? 0) - 22) / (threshold - 22))) * 5);
  });
  const ink = useAnimatedProps(() => ({ d: frames[frame.get()] }));
  const base = useAnimatedProps(() => ({ fillOpacity: Math.min(1, frame.get() / 5) * 0.2 }));
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${grid} ${grid}`} accessible={false}>
      <PixelPath d={track} fill={colors.prominent} animatedProps={base} />
      <PixelPath fill={colors.prominent} animatedProps={ink} />
    </Svg>
  );
}

// Keep native overscroll, insets and refresh callbacks. Once the pull commits,
// hand the animation to a non-interactive sibling above the scrolling content.
export function NativeRefresh(props: RefreshControlProps) {
  const { colors } = useTheme();
  return <RefreshControl {...props}
    colors={props.refreshing ? ["transparent"] : [colors.prominent]}
    progressBackgroundColor={props.refreshing ? "transparent" : colors.surface}
    tintColor={props.refreshing ? "transparent" : colors.prominent} />;
}

export function RefreshBadge({ label, top = 12 }: { label: string; top?: number }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLabel={label} accessibilityRole="progressbar" pointerEvents="none"
      style={{ position: "absolute", top, alignSelf: "center", zIndex: 5, borderRadius: 22,
        backgroundColor: colors.surface, borderColor: colors.line, borderWidth: 1, padding: 10 }}>
      <PixelRefresh refreshing />
    </View>
  );
}

export function PullRefresh({
  children,
  offset,
  refreshing,
  onRefresh,
  label = "Refreshing",
}: PropsWithChildren<{
  offset: SharedValue<number>;
  refreshing: boolean;
  onRefresh: () => void;
  /** What the spinner announces ("Refreshing notes"). */
  label?: string;
}>) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const pull = useSharedValue(0);
  const fromTop = useSharedValue(false);
  const gesture = useMemo(
    () =>
      Gesture.Simultaneous(
        Gesture.Native(),
        Gesture.Pan()
          .enabled(!refreshing && Platform.OS === "android")
          .activeOffsetY(12)
          .onBegin(() => {
            fromTop.set(offset.get() <= 1);
          })
          .onUpdate((event) => {
            if (fromTop.get())
              pull.set(
                Math.max(0, event.translationY) /
                  (2 + Math.max(0, event.translationY) / 160),
              );
          })
          .onEnd((event) => {
            if (
              fromTop.get() &&
              (pull.get() > threshold || (pull.get() > 24 && event.velocityY > 1200))
            )
              scheduleOnRN(onRefresh);
          })
          .onFinalize(() => {
            pull.set(withSpring(0, { duration: 300, dampingRatio: 1 }));
          }),
      ),
    [refreshing, fromTop, offset, pull, onRefresh],
  );
  const indicator = useAnimatedStyle(() => ({
    opacity: refreshing ? 1 : Math.min(1, pull.get() / 32),
    transform: [
      { translateY: reduced ? 8 : refreshing ? 16 : Math.min(16, pull.get() - 28) },
    ],
  }));
  if (Platform.OS !== "android") return (
    <View style={{ flex: 1 }}>
      {children}
      {refreshing && <RefreshBadge label={label} />}
    </View>
  );
  return (
    <View style={{ flex: 1 }}>
      <GestureDetector gesture={gesture}>{children}</GestureDetector>
      <Animated.View
        pointerEvents="none"
        style={[
          {
            position: "absolute",
            top: 0,
            alignSelf: "center",
            width: 48,
            height: 44,
            borderRadius: 24,
            backgroundColor: colors.surface,
            borderWidth: 1,
            borderColor: colors.line,
            alignItems: "center",
            justifyContent: "center",
            boxShadow: "0 4px 16px #00000018",
          },
          indicator,
        ]}
      >
        <View accessible={refreshing} accessibilityRole="progressbar" accessibilityLabel={label}>
          <PixelRefresh refreshing={refreshing} pull={pull} />
        </View>
      </Animated.View>
    </View>
  );
}
