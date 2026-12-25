import { allowDestination } from "../src/ui/ConnectionGate";
import { useDockInset } from "../src/ui/useDockInset";
import { router } from "expo-router";
import { ScrollView } from "react-native";
import { BOTTOM_BAR_SECTIONS } from "../src/features/BottomBar";
import { useBottomBarPrefs } from "../src/state/bottomBar";
import { bottomBarLayout } from "../src/state/bottomBarModel";
import { InsetGroup, ListRow } from "../src/ui/List";
import { space } from "../src/ui/theme";

export default function Menu() {
  const dockInset = useDockInset();
  const { prefs } = useBottomBarPrefs();
  const { overflow } = bottomBarLayout(prefs);
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ padding: space.lg, paddingBottom: dockInset || space.lg, gap: space.lg }}>
      {overflow.length > 0 && (
        <InsetGroup>
          {overflow.map(id => {
            const section = BOTTOM_BAR_SECTIONS[id];
            return (
              <ListRow
                key={id}
                title={section.title}
                leading={section.icon}
                onPress={() => { if (allowDestination(section.href)) router.navigate(section.href as never); }}
              />
            );
          })}
        </InsetGroup>
      )}
      <InsetGroup>
        <ListRow title="Settings" leading="gearshape" onPress={() => router.navigate("/settings")} />
      </InsetGroup>
    </ScrollView>
  );
}
