import { useMemo, type PropsWithChildren } from "react";
import { Platform, RefreshControl, View, type RefreshControlProps } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { WingHeart } from "./MagicLoading";
import { Icon } from "./primitives";
import { useTheme } from "./theme";

// Keep native overscroll, insets and refresh callbacks. Once the pull commits,
// hand the animation to a non-interactive sibling above the scrolling content.
export function NativeRefresh(props: RefreshControlProps) {
  const { dark, colors } = useTheme();
  const pink = dark ? "#FF9FCC" : "#C33176";
  return <RefreshControl {...props}
    colors={props.refreshing ? ["transparent"] : [pink, colors.prominent]}
    progressBackgroundColor={props.refreshing ? "transparent" : colors.surface}
    tintColor={props.refreshing ? "transparent" : pink} />;
}

export function RefreshBadge({ label, top = 12 }: { label: string; top?: number }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLabel={label} accessibilityRole="progressbar" pointerEvents="none"
      style={{ position: "absolute", top, alignSelf: "center", zIndex: 5, borderRadius: 22,
        backgroundColor: colors.surface, borderColor: colors.line, borderWidth: 1, padding: 10 }}>
      <WingHeart />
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
              (pull.get() > 48 || (pull.get() > 24 && event.velocityY > 1200))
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
      { translateY: reduced ? 8 : refreshing ? 16 : pull.get() - 28 },
      {
        scaleX: reduced || refreshing ? 1 : 1 + Math.min(pull.get(), 64) / 256,
      },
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
        {refreshing ? (
          <View accessible accessibilityRole="progressbar" accessibilityLabel={label}><WingHeart /></View>
        ) : (
          <Icon name="arrow.clockwise" size={19} />
        )}
      </Animated.View>
    </View>
  );
}
