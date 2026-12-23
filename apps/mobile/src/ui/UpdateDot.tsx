import { useIsFocused } from "expo-router";
import Animated from "react-native-reanimated";
import { Star, useLoadingMotion } from "./MagicLoading";
import { useTheme } from "./theme";

export function UpdateDot({ busy, failed }: { busy: boolean; failed: boolean }) {
  const { colors } = useTheme();
  const focused = useIsFocused();
  const moving = useLoadingMotion(busy && focused && !failed);
  return (
    <Animated.View accessible={false} style={moving ? {
      animationName: { from: { opacity: 1 }, to: { opacity: 0.45 } },
      animationDuration: 800, animationDirection: "alternate", animationIterationCount: "infinite",
    } : undefined}>
      <Star size={12} color={failed ? colors.negative : busy ? colors.prominent : colors.muted} />
    </Animated.View>
  );
}
