import { useCallback, useEffect, useMemo, useState, type PropsWithChildren } from "react";
import { PixelRatio, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import Svg, { Path } from "react-native-svg";
import { useLoadingMotion } from "./MagicLoading";
import { frames, grid, stages, steps, track, pullFrame, acceptsPull } from "./refreshPixels";
import { useTheme } from "./theme";

const PixelPath = Animated.createAnimatedComponent(Path);

export function usePullOffset() {
  const offset = useSharedValue(0);
  const onScroll = useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    offset.set(nativeEvent.contentOffset.y + (nativeEvent.contentInset?.top ?? 0));
  }, [offset]);
  return { offset, onScroll };
}

export function PullRefresh({
  children, offset, refreshing, onRefresh, label = "Refreshing", enabled = true, top = 16,
}: PropsWithChildren<{
  offset: SharedValue<number>;
  refreshing: boolean;
  onRefresh: () => void;
  label?: string;
  enabled?: boolean;
  top?: number;
}>) {
  const { colors } = useTheme();
  const moving = useLoadingMotion();
  const pull = useSharedValue(0);
  const fromTop = useSharedValue(false);
  const committed = useSharedValue(false);
  const visibility = useSharedValue(1);
  const phase = useSharedValue(0);
  const rotation = useSharedValue(0);
  const density = PixelRatio.get();
  const size = grid * Math.max(1, Math.round(22 * density / grid)) / density;

  // A cached or skipped request can begin and end in the same React batch.
  // Acknowledge each release even when refreshing never renders as true.
  const [request, setRequest] = useState(0);
  const refresh = useCallback(() => {
    setRequest(n => n + 1);
    onRefresh();
  }, [onRefresh]);

  useEffect(() => {
    if (refreshing) {
      visibility.set(1);
      committed.set(true);
    } else if (committed.get()) {
      visibility.set(withTiming(0, { duration: moving ? 180 : 0 }, finished => {
        if (finished) {
          pull.set(0);
          committed.set(false);
          visibility.set(1);
        }
      }));
    }
  }, [request, refreshing, committed, pull, visibility, moving]);

  const gesture = useMemo(() => Gesture.Simultaneous(
    Gesture.Native(),
    Gesture.Pan()
      .enabled(enabled && !refreshing)
      .activeOffsetY(12)
      .failOffsetX([-18, 18])
      .onBegin(() => {
        fromTop.set(!committed.get() && offset.get() <= 1);
      })
      .onUpdate(event => {
        if (!fromTop.get() || committed.get()) return;
        const distance = Math.max(0, event.translationY);
        pull.set(distance / (2 + distance / 160));
      })
      .onEnd((event, success) => {
        if (!success || !fromTop.get() || committed.get() || !acceptsPull(pull.get(), event.velocityY)) return;
        // Latch on the UI thread before React or a slow network callback runs.
        committed.set(true);
        scheduleOnRN(refresh);
      })
      .onFinalize(() => {
        if (fromTop.get() && !committed.get()) {
          pull.set(withTiming(0, { duration: moving ? 160 : 0 }));
        }
        fromTop.set(false);
      }),
  ), [enabled, refreshing, committed, fromTop, offset, pull, moving, refresh]);

  useAnimatedReaction(
    () => committed.get() && moving,
    run => {
      cancelAnimation(phase);
      cancelAnimation(rotation);
      rotation.set(0);
      if (!run) {
        phase.set(0);
        return;
      }
      const first = pullFrame(pull.get());
      const duration = (stages - first) * 34;
      phase.set(first);
      phase.set(withTiming(stages, { duration, easing: Easing.linear }));
      rotation.set(withDelay(duration, withRepeat(
        withTiming(steps, { duration: 1000, easing: Easing.linear }), -1,
      )));
    },
  );
  const frame = useDerivedValue(() => {
    if (!moving) return committed.get() ? stages : 0;
    const start = pullFrame(pull.get());
    if (!committed.get()) return start;
    return Math.max(start, Math.floor(phase.get())) + Math.floor(rotation.get()) % steps;
  });
  const ink = useAnimatedProps(() => ({ d: frames[frame.get()] }));
  const base = useAnimatedProps(() => ({ fillOpacity: Math.min(1, frame.get() / 5) * 0.2 }));
  const indicator = useAnimatedStyle(() => ({
    opacity: committed.get() ? visibility.get() : Math.min(1, pull.get() / 24),
    transform: [{
      translateY: moving ? Math.min(0, pull.get() - 44) * (1 - phase.get() / stages) : 0,
    }],
  }));

  return (
    <View style={{ flex: 1 }}>
      <GestureDetector gesture={gesture}>{children}</GestureDetector>
      <Animated.View
        pointerEvents="none"
        accessible={refreshing}
        accessibilityElementsHidden={!refreshing}
        importantForAccessibility={refreshing ? "yes" : "no-hide-descendants"}
        accessibilityRole="progressbar"
        accessibilityLabel={label}
        style={[{
          position: "absolute", top, alignSelf: "center", width: 48, height: 44,
          borderRadius: 24, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line,
          alignItems: "center", justifyContent: "center", boxShadow: "0 4px 16px #00000018",
        }, indicator]}
      >
        <Svg width={size} height={size} viewBox={`0 0 ${grid} ${grid}`} accessible={false}>
          <PixelPath d={track} fill={colors.prominent} animatedProps={base} />
          <PixelPath fill={colors.prominent} animatedProps={ink} />
        </Svg>
      </Animated.View>
    </View>
  );
}
