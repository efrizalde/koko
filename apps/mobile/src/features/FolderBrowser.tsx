// The target computer's folder browser (projects.browse), shared by New
// project and the Folders editor (#997). With a selection, each row carries a
// checkbox that ticks the folder while a tap on the row itself navigates
// into it, so picks survive browsing other directories. Without one, it is
// the plain single-folder browser the group flow uses.
import * as Haptics from "expo-haptics";
import { Pressable, View } from "react-native";
import type { ProjectsBrowseResult } from "../../../../packages/koko-client/src/types";
import { folderName } from "../state/folderSelection";
import { shortPath } from "../state/projectList";
import { Check } from "../ui/CheckRow";
import { InsetGroup, ListRow, SectionFooter, SectionHeader } from "../ui/List";
import { Empty, Icon } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";

export interface FolderSelection {
  selected: readonly string[];
  onToggle: (path: string) => void;
  /** Folders already in the project: shown ticked and not pickable again. */
  already?: readonly string[];
  /** No more folders can join the batch; unticking still works. */
  full?: boolean;
}

function FolderCheck({
  label,
  checked,
  disabled,
  onToggle,
}: {
  /** Name and full path, so same-name folders stay apart by ear. */
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={() => {
        void Haptics.selectionAsync();
        onToggle();
      }}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.38 : 1 }}
    >
      <Check checked={checked} />
    </Pressable>
  );
}

export function FolderBrowser({
  browse,
  home,
  title,
  root,
  onOpen,
  choose,
  selection,
  hasMoreHint = "Some folders aren’t listed. Open a folder to see inside it.",
}: {
  browse: ProjectsBrowseResult;
  /** The target computer's home, for shortening the heading path. */
  home: string | null;
  title?: string;
  hasMoreHint?: string;
  /** Browsing stays inside this folder ("Add folder…"). */
  root?: string;
  onOpen: (path: string) => void;
  choose?: { title: string; disabled?: boolean; onPress: () => void };
  selection?: FolderSelection;
}) {
  const { colors } = useTheme();
  const atRoot = !!root && browse.path === root;
  const check = (path: string, name: string) => {
    if (!selection) return undefined;
    const already = !!selection.already?.includes(path);
    const checked = already || selection.selected.includes(path);
    return (
      <FolderCheck
        label={`${name}, ${path}${already ? ", already added" : ""}`}
        checked={checked}
        disabled={already || (!!selection.full && !checked)}
        onToggle={() => selection.onToggle(path)}
      />
    );
  };
  return (
    <View style={{ marginTop: space.sm }}>
      <SectionHeader title={title ?? `Folders in ${shortPath(browse.path, home)}`} count={selection?.selected.length || undefined} inset first />
      <InsetGroup>
        {choose && !choose.disabled ? <ListRow title={choose.title} leading="checkmark.circle" onPress={choose.onPress} /> : null}
        {selection ? (
          <ListRow
            title={folderName(browse.path)}
            subtitle={selection.already?.includes(browse.path) ? "Already added" : "This folder"}
            leading="folder"
            label={`${folderName(browse.path)}, ${browse.path}, ${selection.already?.includes(browse.path) ? "already added" : "this folder"}`}
            trailingControl={check(browse.path, folderName(browse.path))}
          />
        ) : null}
        {browse.parent && !atRoot ? <ListRow title="Parent folder" leading="arrow.uturn.up" onPress={() => onOpen(browse.parent!)} /> : null}
        {browse.directories.map((d) => (
          <ListRow
            key={d.path}
            title={d.name}
            subtitle={selection?.already?.includes(d.path) ? "Already added" : undefined}
            leading="folder"
            chevron={!selection}
            label={`Open ${d.name}, ${d.path}`}
            trailingControl={
              selection ? (
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  {check(d.path, d.name)}
                  <View accessible={false} importantForAccessibility="no-hide-descendants">
                    <Icon name="chevron.right" size={12} color={colors.muted} />
                  </View>
                </View>
              ) : undefined
            }
            onPress={() => onOpen(d.path)}
          />
        ))}
        {!browse.directories.length ? <Empty variant="inline" title="No subfolders here." /> : null}
      </InsetGroup>
      {browse.has_more ? <SectionFooter inset>{hasMoreHint}</SectionFooter> : null}
    </View>
  );
}
