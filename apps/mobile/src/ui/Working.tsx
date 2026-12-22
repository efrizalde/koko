import { View } from "react-native";
import Animated from "react-native-reanimated";
import { useTheme } from "./theme";
import { Star, useLoadingMotion } from "./MagicLoading";
import { T } from "./primitives";

const breathe = {
  "0%": { opacity: 0.32, transform: [{ scale: 0.68 }] },
  "42%": { opacity: 1, transform: [{ scale: 1 }] },
  "84%": { opacity: 0.32, transform: [{ scale: 0.68 }] },
  "100%": { opacity: 0.32, transform: [{ scale: 0.68 }] },
};

export function Working({ label = "Working", active = true }: { label?: string; active?: boolean }) {
  const { colors } = useTheme();
  const moving = useLoadingMotion(active);
  return (
    <View accessible accessibilityLabel={label} accessibilityState={{ busy: active }}
      style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: 22 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        {[8, 11, 8].map((size, index) => (
          <Animated.View key={index} style={moving ? {
            animationName: breathe,
            animationDuration: 1650,
            animationDelay: index * 160,
            animationFillMode: "backwards",
            animationTimingFunction: "ease-in-out",
            animationIterationCount: "infinite",
          } : undefined}>
            <Star size={size} color={colors.prominent} />
          </Animated.View>
        ))}
      </View>
      <T variant="footnote" tone="secondary" style={{ flexShrink: 1 }}>{label}</T>
    </View>
  );
}
