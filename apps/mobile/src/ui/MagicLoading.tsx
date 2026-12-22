import { useSyncExternalStore, type PropsWithChildren } from "react";
import { AppState, View, type ColorValue } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";
import { useTheme } from "./theme";

// Keep the sparkle still so the arc is the only moving part.
export const starPath = "M6 0C6.9 4.2 7.8 5.1 12 6C7.8 6.9 6.9 7.8 6 12C5.1 7.8 4.2 6.9 0 6C4.2 5.1 5.1 4.2 6 0Z";
const spin = {
  from: { transform: [{ rotate: "0deg" }] },
  to: { transform: [{ rotate: "360deg" }] },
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

export function LoadingRing({ size = 20, color, active = true }: {
  size?: number;
  color?: ColorValue;
  active?: boolean;
}) {
  const { colors } = useTheme();
  const moving = useLoadingMotion(active);
  const ink = color ?? colors.prominent;
  return (
    <View accessible={false} style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Animated.View style={[{ position: "absolute", width: size, height: size }, moving && {
        animationName: spin,
        animationDuration: 1000,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }]}>
        <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
          <Circle cx={12} cy={12} r={10} stroke={ink} strokeOpacity={0.2} strokeWidth={2.4} fill="none" />
          <Path d="M12 2A10 10 0 0 1 22 12" stroke={ink} strokeWidth={2.4} strokeLinecap="round" fill="none" />
        </Svg>
      </Animated.View>
      {size >= 20 && <Star size={Math.round(size * 0.4)} color={ink} />}
    </View>
  );
}

export function LoadingPlaceholder({ children, label }: PropsWithChildren<{ label: string }>) {
  const moving = useLoadingMotion();
  return (
    <View accessible accessibilityLabel={label} accessibilityRole="progressbar" accessibilityState={{ busy: true }}>
      <View style={{ alignItems: "center", justifyContent: "center", height: 36 }}>
        <LoadingRing size={26} />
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
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={{ height: compact ? 3 : 4, borderRadius: 4, overflow: "hidden", backgroundColor: colors.line }}>
      <Animated.View style={{
        height: "100%", borderRadius: 4, backgroundColor: failed ? colors.negative : colors.prominent,
        width: `${percent}%`, transitionProperty: "width", transitionDuration: reduced ? 0 : 220,
      }} />
    </View>
  );
}
