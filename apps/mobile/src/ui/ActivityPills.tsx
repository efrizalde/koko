import { useState } from "react";
import { View, type LayoutRectangle } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, withSpring } from "react-native-reanimated";
import { ActivitySurface } from "./ActivitySurface";
import { T, Tap } from "./primitives";
import { radius, useTheme } from "./theme";
import { RECOIL } from "../components/liquid/motion";

export type ActivityPillOption<V extends string> = { value: V; label: string; count?: number };

/** Shared rail for feed scopes. One glass surface and one moving selection lens. */
export function ActivityPills<V extends string>({
  options, value, onChange, label = "Activity sections",
}: { options: readonly ActivityPillOption<V>[]; value: V; onChange: (value: V) => void; label?: string }) {
  const reduced = useReducedMotion();
  const { colors, dark } = useTheme();
  const [frames, setFrames] = useState<Record<string, LayoutRectangle>>({});
  const active = frames[value];
  const selected = useAnimatedStyle(() => active ? {
    opacity: 1,
    width: reduced ? active.width : withSpring(active.width, RECOIL),
    transform: [{ translateX: reduced ? active.x : withSpring(active.x, RECOIL) }],
  } : { opacity: 0 });
  return (
    <ActivitySurface variant="glass" style={{ marginHorizontal: 12, borderRadius: radius.full }}>
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: "row", padding: 3, minHeight: 42 }}>
        <Animated.View pointerEvents="none" style={[{ position: "absolute", top: 3, bottom: 3, borderRadius: radius.full, backgroundColor: dark ? "#FFFFFF2E" : colors.surface, borderWidth: 1, borderColor: dark ? "#FFFFFF55" : colors.line, boxShadow: "0 2px 8px #00000020" }, selected]} />
        {options.map(option => {
          const chosen = option.value === value;
          return <View key={option.value} onLayout={e => setFrames(old => ({ ...old, [option.value]: e.nativeEvent.layout }))} style={{ flex: 1 }}>
            <Tap label={`${option.label}${option.count == null ? "" : `, ${option.count}`}`} selected={chosen} feedback="none" onPress={() => onChange(option.value)} style={{ minHeight: 36, paddingHorizontal: 8, alignItems: "center", justifyContent: "center", borderRadius: radius.full }}>
              <T variant="footnote" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72} style={{ color: chosen ? (dark ? "#FFFFFF" : colors.ink) : (dark ? "#FFFFFFA8" : colors.secondary), fontWeight: chosen ? "700" : "600" }}>
                {option.label}{option.count == null ? "" : `  ${option.count}`}
              </T>
            </Tap>
          </View>;
        })}
      </View>
    </ActivitySurface>
  );
}
