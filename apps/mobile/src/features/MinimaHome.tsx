import { View } from "react-native";
import { Icon, T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";
import { HomePal } from "./HomePal";

// Part of the activity FlatList. Leave 44 pt plus the list gap for the filter rail.
export function MinimaHome({ height, clearance, onShowThreads }: {
  height: number;
  clearance: number;
  onShowThreads: () => void;
}) {
  const { colors } = useTheme();
  const available = height - clearance;
  return (
    <View style={{ height: height + 44, paddingBottom: clearance + 44, alignItems: "center" }}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md }}>
        {available > 240 && <HomePal size={Math.min(112, available * 0.2)} />}
        {available > 108 && (
          <T variant="title" accessibilityRole="header" style={{ textAlign: "center" }}>What’s on your mind?</T>
        )}
      </View>
      <Tap label="Show threads" onPress={onShowThreads}
        style={{ minHeight: 56, alignItems: "center", gap: 4, justifyContent: "center" }}>
        <T variant="subhead" tone="secondary">Threads</T>
        <Icon name="chevron.down" color={colors.secondary} size={14} />
      </Tap>
    </View>
  );
}
