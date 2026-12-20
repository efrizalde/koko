import { useState } from "react";
import { View, type LayoutRectangle } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, withSpring } from "react-native-reanimated";
import { T, Tap } from "./primitives";
import { radius, useTheme } from "./theme";
import { RECOIL } from "../components/liquid/motion";

export type ActivityPillOption<V extends string> = { value: V; label: string; count?: number };

/** Shared rail for feed scopes. Only the selected option has a moving fill. */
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
    <View style={{ marginHorizontal: 16 }}>
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: "row", justifyContent: "space-between", minHeight: 44 }}>
        <Animated.View pointerEvents="none" style={[{ position: "absolute", top: 4, bottom: 4, borderRadius: radius.full, backgroundColor: dark ? colors.prominent : colors.ink }, selected]} />
        {options.map(option => {
          const chosen = option.value === value;
          return <View key={option.value} onLayout={e => {
            const layout = e.nativeEvent.layout;
            setFrames(old => old[option.value]?.x === layout.x && old[option.value]?.width === layout.width
              ? old : { ...old, [option.value]: layout });
          }} style={{ flex: option.value === "all" ? 0.55 : 1 }}>
            <Tap label={`${option.label}${option.count == null ? "" : `, ${option.count}`}`} selected={chosen} feedback="none" onPress={() => onChange(option.value)} style={{ minHeight: 44, paddingHorizontal: 4, alignItems: "center", justifyContent: "center", borderRadius: radius.full }}>
              <T variant="footnote" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72} style={{ color: chosen ? colors.background : colors.secondary, fontWeight: chosen ? "600" : "500" }}>
                {option.label}{option.count == null ? "" : `  ${option.count}`}
              </T>
            </Tap>
          </View>;
        })}
      </View>
    </View>
  );
}
