import { View } from "react-native";
import { LoadingRing } from "./MagicLoading";
import { T } from "./primitives";

export function Working({ label = "Working", active = true }: { label?: string; active?: boolean }) {
  return (
    <View accessible accessibilityLabel={label} accessibilityState={{ busy: active }}
      style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: 22 }}>
      <LoadingRing active={active} />
      <T variant="footnote" tone="secondary" style={{ flexShrink: 1 }}>{label}</T>
    </View>
  );
}
