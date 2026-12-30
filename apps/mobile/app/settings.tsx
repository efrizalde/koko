import { requiresConnection } from "../src/state/connectionGate";
import { allowEntry, useMachineAccess } from "../src/ui/ConnectionGate";
// Settings. Phone: a grouped list of categories, each its own page. iPad: the
// same list as a rail beside the selected page.
import Constants from "expo-constants";
import { Stack } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { appVersion } from "../src/features/settings/AppUpdates";
import {
  SettingsBody,
  TITLES,
  openCategory,
  useCategories,
  type Category,
  type CategoryId,
} from "../src/features/settings/categories";
import { useLayout } from "../src/state/layout";
import { currentClient } from "../src/state/runtime";
import { choiceMenu, pickSettingsMachine, settingsClient, useSettingsChoice } from "../src/state/machineChoice";
import { ListRow, SectionFooter, SectionHeader, InsetGroup } from "../src/ui/List";
import { Page } from "../src/ui/primitives";
import { DOCK_CLEARANCE } from "../src/ui/dockLayout";
import { CONTENT_MAX_WIDTH, gutter, space, useTheme } from "../src/ui/theme";

const RAIL_WIDTH = 320;

function versionLine() {
  const daemon = (settingsClient() ?? currentClient())?.info?.version;
  return [`Koko for mobile ${appVersion() || Constants.nativeAppVersion || ""}`.trim(), daemon ? `Koko ${daemon} on the computer` : null]
    .filter(Boolean)
    .join(" · ");
}

function Groups({
  selected,
  onSelect,
}: {
  selected?: CategoryId;
  onSelect: (id: CategoryId) => void;
}) {
  const { phone, computer, computerName } = useCategories();
  // With more than one machine, the machine settings below belong to the one picked here.
  const choice = useSettingsChoice();
  const row = (item: Category) => (
    <ListRow
      key={item.id}
      title={item.title}
      leading={item.icon}
      subtitle={item.subtitle}
      badge={item.badge}
      compact
      selected={selected === item.id}
      chevron={!selected}
      onPress={() => { if (allowEntry("settings-detail", { category: item.id })) onSelect(item.id); }}
    />
  );
  return (
    <>
      <SectionHeader title="On this phone" inset first />
      <InsetGroup>{phone.map(row)}</InsetGroup>
      <SectionHeader title={`On ${computerName}`} inset />
      <InsetGroup>
        {choice ? (
          <ListRow
            title="Machine"
            leading="laptopcomputer"
            value={choice.name}
            valueMenu={choiceMenu(choice, pickSettingsMachine)}
          />
        ) : null}
        {computer.map(row)}
      </InsetGroup>
      <SectionFooter inset>{versionLine()}</SectionFooter>
    </>
  );
}

export default function SettingsScreen() {
  const { colors } = useTheme();
  const { wide, width, regular } = useLayout();
  const insets = useSafeAreaInsets();
  const [choice, setSelected] = useState<CategoryId>("appearance");
  const live = useMachineAccess();
  const selected = !live && requiresConnection("settings-detail", { category: choice }) ? "appearance" : choice;
  if (!wide)
    return (
      <Page grouped bottomClearance={regular ? 0 : DOCK_CLEARANCE}>
        <Stack.Screen options={{ headerStyle: { backgroundColor: colors.grouped } }} />
        <Groups onSelect={openCategory} />
      </Page>
    );
  const detailWidth = width - RAIL_WIDTH;
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.grouped }}>
      <Stack.Screen options={{ title: TITLES[selected], headerStyle: { backgroundColor: colors.grouped } }} />
      <ScrollView
        style={{ width: RAIL_WIDTH, flexGrow: 0, borderRightWidth: 0.5, borderColor: colors.line }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space["2xl"] }}
        showsVerticalScrollIndicator={false}
      >
        <Groups selected={selected} onSelect={setSelected} />
      </ScrollView>
      <ScrollView
        key={selected}
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{
          paddingHorizontal: gutter(detailWidth),
          paddingTop: space.lg,
          paddingBottom: insets.bottom + space["2xl"],
          width: "100%",
          maxWidth: CONTENT_MAX_WIDTH,
          alignSelf: "center",
        }}
      >
        <SettingsBody category={selected} />
      </ScrollView>
    </View>
  );
}
