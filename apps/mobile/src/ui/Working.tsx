import { View } from "react-native";
import { WingHeart } from "./MagicLoading";
import { T } from "./primitives";

export function Working({ label = "Working", active = true }: { label?: string; active?: boolean }) {
  return (
    <View accessible accessibilityLabel={label} accessibilityState={{ busy: active }}
      style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: 22 }}>
      <WingHeart active={active} />
      <T variant="footnote" tone="secondary" style={{ flexShrink: 1 }}>{label}</T>
    </View>
  );
}
