import { View } from "react-native";
import { SectionFooter, SectionHeader } from "../../ui/List";
import { Icon, T, Tap } from "../../ui/primitives";
import { radius, space, useTheme } from "../../ui/theme";
import { HomePal } from "../HomePal";

function Preview({ minimal }: { minimal: boolean }) {
  const { colors } = useTheme();
  const bar = (width: number, height = 3, color = colors.line) => (
    <View style={{ width, height, backgroundColor: color, borderRadius: 6 }} />
  );
  return (
    <View style={{ width: 94, height: 192, borderRadius: 14, padding: 8, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.line }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {bar(10, 4, colors.ink)}
        {bar(26, 4, colors.secondary)}
        {bar(5, 4, colors.ink)}
      </View>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}>
        {minimal ? <HomePal size={29} /> : bar(24, 6, colors.surface)}
        {bar(57, 5, colors.ink)}
        {!minimal && (
          <View style={{ gap: 7, marginTop: 9 }}>
            {bar(30, 3, colors.secondary)}
            {[48, 62, 53].map((width) => (
              <View key={width} style={{ gap: 4 }}>
                {bar(width, 4, colors.secondary)}
                {bar(74)}
              </View>
            ))}
          </View>
        )}
      </View>
      {minimal ? (
        <View style={{ alignItems: "center", gap: 6 }}>
          {bar(20, 3, colors.secondary)}
          {bar(74, 12, colors.prominent)}
        </View>
      ) : (
        <View style={{ padding: 5, gap: 5, backgroundColor: colors.surface, borderRadius: 7 }}>
          {bar(32)}
          {bar(64, 6)}
        </View>
      )}
    </View>
  );
}

export function HomeStylePicker() {
  const { colors, homeStyle, setHomeStyle } = useTheme();
  return (
    <>
      <SectionHeader title="Home screen" inset />
      <View style={{ flexDirection: "row", gap: space.sm, paddingHorizontal: space.lg }}>
        {(["full", "minima"] as const).map((value) => {
          const selected = homeStyle === value;
          const label = value === "full" ? "Full" : "Minima";
          return (
            <Tap key={value} label={value === "full" ? "Full, default" : label}
              selected={selected} onPress={() => setHomeStyle(value)}
              style={{ flex: 1, alignItems: "center", padding: space.sm, gap: space.sm,
                borderRadius: radius.lg, backgroundColor: colors.surface,
                borderWidth: 2, borderColor: selected ? colors.accent : colors.line }}>
              <Preview minimal={value === "minima"} />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <T variant="headline" style={{ flexShrink: 1 }}>{label}</T>
                <Icon name={selected ? "checkmark.circle.fill" : "circle"} size={18} color={selected ? colors.accent : colors.muted} />
              </View>
            </Tap>
          );
        })}
      </View>
      <SectionFooter inset>
        {homeStyle === "full"
          ? "Full is the default. See recent work and the composer on Home."
          : "Swipe up for threads. Swipe down from the top of the list to return."}
      </SectionFooter>
    </>
  );
}
