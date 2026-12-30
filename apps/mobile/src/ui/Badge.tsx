// A short label on what it stands beside ("Experimental"): the phone's match for the desktop's info `Badge`.
import { View } from "react-native";
import { T } from "./primitives";
import { radius, space, useTheme } from "./theme";

export function Badge({ children }: { children: string }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        alignSelf: "center",
        flexShrink: 0,
        paddingHorizontal: space.sm,
        paddingVertical: space["2xs"],
        borderRadius: radius.full,
        backgroundColor: colors.accentSoft,
      }}
    >
      <T variant="caption" tone="accent" numberOfLines={1} style={{ fontWeight: "600" }}>
        {children}
      </T>
    </View>
  );
}
