import { View, type ActivityIndicatorProps } from "react-native";
import { LoadingRing } from "./MagicLoading";

export function Busy({ animating = true, hidesWhenStopped = true, size, color, style, ...props }: ActivityIndicatorProps) {
  if (!animating && hidesWhenStopped) return null;
  const width = typeof size === "number" ? size : size === "large" ? 40 : 22;
  return (
    <View accessibilityRole="progressbar" accessibilityLabel="Loading" {...props}
      style={[{ width, height: width, alignItems: "center", justifyContent: "center" }, style]}>
      <LoadingRing size={width} color={color ?? undefined} active={animating} />
    </View>
  );
}
