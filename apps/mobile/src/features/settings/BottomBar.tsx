// Settings › Bottom bar: reorder the phone bar's customizable sections and
// hide the ones that go unused. Home and Search are fixed; the first
// enabled sections sit in the bar and the rest wait in More, so the footer
// names where each row lands right now. Changes apply to the bar below as
// soon as they are made and are kept on this phone.
import { View } from "react-native";
import { useBottomBarPrefs } from "../../state/bottomBar";
import { bottomBarLayout } from "../../state/bottomBarModel";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../../ui/List";
import { IconButton } from "../../ui/primitives";
import { Toggle } from "../../ui/Toggle";
import { useTheme } from "../../ui/theme";
import { BOTTOM_BAR_SECTIONS } from "../BottomBar";

export function BottomBarSettings() {
  const { prefs, move, setHidden, reset } = useBottomBarPrefs();
  const { colors } = useTheme();
  const { bar } = bottomBarLayout(prefs);
  const place = (id: (typeof prefs.order)[number]) =>
    prefs.hidden.includes(id)
      ? "Hidden"
      : bar.includes(id)
        ? "In the bar"
        : "In More";
  return (
    <>
      <SectionHeader title="Bottom bar" inset first />
      <InsetGroup>
        {prefs.order.map((id, index) => {
          const section = BOTTOM_BAR_SECTIONS[id];
          const shown = !prefs.hidden.includes(id);
          return (
            <ListRow
              key={id}
              title={section.title}
              subtitle={place(id)}
              subtitleLines={1}
              leading={section.icon}
              dimmed={!shown}
              label={`${section.title}, ${place(id).toLowerCase()}`}
              trailing={
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <IconButton
                    name="chevron.up"
                    label={`Move ${section.title} earlier`}
                    disabled={index === 0}
                    onPress={() => move(id, -1)}
                  />
                  <IconButton
                    name="chevron.down"
                    label={`Move ${section.title} later`}
                    disabled={index === prefs.order.length - 1}
                    onPress={() => move(id, 1)}
                  />
                  <Toggle
                    accessibilityLabel={`Show ${section.title} in the bottom bar`}
                    value={shown}
                    onValueChange={(value) => setHidden(id, !value)}
                    trackColor={{ true: colors.accent }}
                  />
                </View>
              }
            />
          );
        })}
      </InsetGroup>
      <SectionFooter inset>
        Home and Search stay visible while you scroll. Your first two enabled
        sections appear next to Home when the bar expands. Find the rest in More.
      </SectionFooter>
      <SectionHeader title="Reset" inset />
      <InsetGroup>
        <ListRow title="Reset order and visibility" onPress={reset} />
      </InsetGroup>
    </>
  );
}
