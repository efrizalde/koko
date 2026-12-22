import { useSyncExternalStore, type PropsWithChildren } from "react";
import { AppState, View, type ColorValue } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { useTheme } from "./theme";

// One pixel grid for the winged heart, the progress marker and the status star.
export const heartPath = "M3 1h2v1h1v1h1V2h1V1h2v1h2v5h-1v1h-1v1H9v1H8v1H7v1H6v-1H5v-1H4V9H3V8H2V7H1V2h2z";
export const starPath = "M5 0h2v3h1v1h1v1h3v2H9v1H8v1H7v3H5V9H4V8H3V7H0V5h3V4h1V3h1z";
const wing = "M0 0h3v1h2v1h2v1h2v6H6V8H4V7H3V6h3V5H2V4H1V3h3V2H0z";
const beat = {
  "0%": { transform: [{ translateY: 1 }, { scale: 0.94 }] },
  "45%": { transform: [{ translateY: -1 }, { scale: 1.04 }] },
  "100%": { transform: [{ translateY: 1 }, { scale: 0.94 }] },
};
const flap = {
  "0%": { transform: [{ scaleY: 0.55 }] },
  "45%": { transform: [{ scaleY: 1 }] },
  "100%": { transform: [{ scaleY: 0.55 }] },
};
function subscribe(notify: () => void) {
  const sub = AppState.addEventListener("change", notify);
  return () => sub.remove();
}
const foreground = () => AppState.currentState === "active";
export function useLoadingMotion(active = true) {
  const visible = useSyncExternalStore(subscribe, foreground);
  const reduced = useReducedMotion();
  return visible && !reduced && active;
}

export function Star({ size, color }: { size: number; color: ColorValue }) {
  return <Svg width={size} height={size} viewBox="0 0 12 12" accessible={false}>
    <Path d={starPath} fill={color} />
  </Svg>;
}

export function WingHeart({ width = 32, color, active = true }: {
  width?: number; color?: ColorValue; active?: boolean;
}) {
  const { dark } = useTheme();
  const moving = useLoadingMotion(active);
  const pink = color ?? (dark ? "#FF9FCC" : "#C33176");
  const mint = color ?? (dark ? "#BFF570" : "#39700E");
  const motion = moving ? {
    animationDuration: 1050, animationTimingFunction: "ease-in-out" as const,
    animationIterationCount: "infinite" as const,
  } : undefined;
  return (
    <Animated.View accessible={false} style={[{ width, height: width / 2 }, moving && {
      ...motion, animationName: beat,
    }]}>
      <Animated.View style={[{ position: "absolute", width, height: width / 2 }, moving && {
        ...motion, animationName: flap, transformOrigin: "center bottom",
      }]}>
        <Svg width="100%" height="100%" viewBox="0 0 32 16">
          <Path fill={mint} transform="translate(0 3)" d={wing} />
          <Path fill={mint} transform="translate(32 3) scale(-1 1)" d={wing} />
        </Svg>
      </Animated.View>
      <Svg width="100%" height="100%" viewBox="0 0 32 16">
        <Path fill={pink} transform="translate(9.5 2)" d={heartPath} />
        <Path fill="#FFF4FB" d="M13 5h2v1h-1v1h-1z" />
      </Svg>
    </Animated.View>
  );
}

export function LoadingPlaceholder({ children, label }: PropsWithChildren<{ label: string }>) {
  const { colors, dark } = useTheme();
  const moving = useLoadingMotion();
  return (
    <View accessible accessibilityLabel={label} accessibilityRole="progressbar" accessibilityState={{ busy: true }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 9, height: 36 }}>
        <Star size={8} color={colors.accent} />
        <WingHeart width={40} />
        <Star size={10} color={dark ? "#FFE09C" : "#A96700"} />
      </View>
      <Animated.View style={moving ? {
        animationName: { from: { opacity: 0.55 }, to: { opacity: 1 } },
        animationDuration: 850, animationDirection: "alternate", animationIterationCount: "infinite",
      } : undefined}>{children}</Animated.View>
    </View>
  );
}

export function MagicProgress({ fraction, failed = false, compact = false }: {
  fraction: number; failed?: boolean; compact?: boolean;
}) {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  const size = compact ? 8 : 12;
  const tint = failed ? colors.negative : dark ? "#BFF570" : "#39700E";
  return (
    <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={{ height: size, justifyContent: "center" }}>
      <View style={{ height: 3, borderRadius: 3, backgroundColor: colors.line }}>
        <Animated.View style={{ height: 3, borderRadius: 3, backgroundColor: tint, width: `${percent}%`,
          transitionProperty: "width", transitionDuration: reduced ? 0 : 220 }} />
      </View>
      <View style={{ position: "absolute", start: 0, end: size, height: size }}>
        <Animated.View style={{ width: `${percent}%`, transitionProperty: "width", transitionDuration: reduced ? 0 : 220 }}>
          <View style={{ position: "absolute", start: "100%" }}>
            <Star size={size} color={failed ? tint : dark ? "#FF9FCC" : "#C33176"} />
          </View>
        </Animated.View>
      </View>
    </View>
  );
}
