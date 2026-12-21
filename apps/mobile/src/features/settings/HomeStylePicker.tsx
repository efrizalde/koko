import { View } from "react-native";
import { SectionFooter, SectionHeader } from "../../ui/List";
import { Icon, T, Tap } from "../../ui/primitives";
import { radius, space, useTheme } from "../../ui/theme";
import { HomePal } from "../HomePal";

function Preview({ minimal }: { minimal: boolean }) {
  const { colors } = useTheme();
  const bar = (width: number, color = colors.line, height = 3) => (
    <View style={{ width, maxWidth: "100%", height, backgroundColor: color, borderRadius: 6 }} />
  );
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={{
      width: "100%", maxWidth: 100, height: 124, borderRadius: radius.md, padding: 7,
      backgroundColor: colors.background, borderWidth: 1, borderColor: colors.line, gap: 6,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {bar(6, colors.ink, 6)}
        {bar(21, colors.secondary)}
        <View style={{ flex: 1 }} />
        {bar(5, colors.secondary, 5)}
      </View>
      {minimal ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}>
          <HomePal size={32} />
          {bar(57, colors.ink)}
        </View>
      ) : (
        <View style={{ flex: 1, gap: 4 }}>
          <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
            {bar(14, colors.prominent, 6)}
            {bar(16)}
            {bar(16)}
          </View>
          {[46, 34].map(width => (
            <View key={width} style={{ flex: 1, backgroundColor: colors.raised, borderRadius: 6, padding: 5, gap: 4 }}>
              {bar(width, colors.ink)}
              {bar(61, colors.muted, 2)}
              <View style={{ flexDirection: "row", gap: 3 }}>
                {bar(20, colors.accentSoft, 5)}
                {bar(15, colors.accentSoft, 5)}
              </View>
            </View>
          ))}
        </View>
      )}
      <View style={{ height: 10, borderRadius: 5, backgroundColor: minimal ? colors.prominent : colors.raised }} />
    </View>
  );
}

export function HomeStylePicker() {
  const { colors, homeStyle, setHomeStyle } = useTheme();
  return (
    <>
      <SectionHeader title="Home screen" inset />
      <View style={{ flexDirection: "row", gap: space.sm }}>
        {(["full", "minima"] as const).map(value => {
          const selected = homeStyle === value;
          const label = value === "full" ? "Full" : "Minima";
          return (
            <Tap key={value} label={label} selected={selected} onPress={() => setHomeStyle(value)}
              style={{
                flex: 1, minWidth: 0, alignItems: "center", padding: space.md, gap: space.sm,
                borderRadius: radius.lg, backgroundColor: colors.panel,
                borderWidth: 1, borderColor: selected ? colors.prominent : colors.line,
              }}>
              <Preview minimal={value === "minima"} />
              <View style={{ flexDirection: "row", width: "100%", alignItems: "center", gap: space.xs }}>
                <T variant="headline" style={{ flex: 1 }}>{label}</T>
                <Icon name={selected ? "checkmark.circle.fill" : "circle"} size={19}
                  color={selected ? colors.prominent : colors.muted} />
              </View>
            </Tap>
          );
        })}
      </View>
      <SectionFooter inset>
        {homeStyle === "full" ? "Open Home directly to your activity cards."
          : "Start with a quiet Home. Swipe up for the same activity cards."}
      </SectionFooter>
    </>
  );
}
