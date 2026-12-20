import { router } from "expo-router";
import { useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { isGroupProject } from "../../../packages/koko-client/src/groups";
import { prepareSearchQuery, rankSearchMatches, searchTextMatch } from "../../../packages/koko-client/src/searchText";
import { beginFreeChat, setDraft, useDraft } from "../src/state/draft";
import { homeOf, shortPath } from "../src/state/projectList";
import { isFreeChatProject } from "../src/state/protocol";
import { currentClient } from "../src/state/runtime";
import { useSpaceProjects } from "../src/state/spaces";
import { InsetGroup, ListRow } from "../src/ui/List";
import { Button, Empty } from "../src/ui/primitives";
import { SearchField } from "../src/ui/Search";
import { gutter, space, useTheme } from "../src/ui/theme";

// Choose the project a new thread starts in (the active space's projects).
export default function ProjectPicker() {
  const projects = useSpaceProjects().filter((p) => !isFreeChatProject(p.id));
  const draft = useDraft();
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [query, setQuery] = useState("");
  const home = homeOf(currentClient()?.info?.data_dir);
  const ranked = query.trim() ? rankSearchMatches(projects, (p) => `${p.name} ${p.path}`, prepareSearchQuery(query)) : null;
  const rangesById = new Map(ranked?.map((entry) => [entry.item.id, searchTextMatch(entry.item.name, query)?.ranges]));
  const shown = ranked ? ranked.map((entry) => entry.item) : projects;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.page }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: gutter(width), gap: space.lg, flexGrow: 1 }}
    >
      <SearchField value={query} onChangeText={setQuery} placeholder="Search projects" />
      {!query.trim() && (
        <InsetGroup>
          <ListRow
            title="Free chat"
            subtitle="Start without a project"
            leading="bubble.left"
            checked={!projects.some(p => p.id === draft.projectId)}
            onPress={() => { beginFreeChat(); router.back(); }}
          />
        </InsetGroup>
      )}
      {shown.length ? (
        <InsetGroup>
          {shown.map((p) => (
            <ListRow
              key={p.id}
              title={p.name}
              titleRanges={rangesById.get(p.id)}
              subtitle={shortPath(p.path, home)}
              subtitleLines={1}
              subtitleEllipsize="middle"
              leading={isGroupProject(p) ? "square.stack.3d.up" : "folder"}
              checked={p.id === draft.projectId}
              onPress={() => {
                setDraft({ projectId: p.id, baseBranch: "", worktree: isFreeChatProject(draft.projectId) ? p.is_git : draft.worktree });
                router.back();
              }}
            />
          ))}
        </InsetGroup>
      ) : (
        <Empty
          icon="folder"
          title={query.trim() ? `No projects match “${query.trim()}”` : "Add your first project"}
          detail="Choose a folder on your computer."
        />
      )}
      <View>
        <Button icon="folder.badge.plus" onPress={() => router.push("/add-project")}>
          Add project
        </Button>
      </View>
    </ScrollView>
  );
}
