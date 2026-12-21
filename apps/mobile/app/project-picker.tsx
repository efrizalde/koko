import { router } from "expo-router";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { FlatList, Keyboard, Platform, StyleSheet, Text, View, type ListRenderItem } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isGroupProject } from "../../../packages/koko-client/src/groups";
import { searchSegments, searchTextMatch } from "../../../packages/koko-client/src/searchText";
import { beginFreeChat, getDraft, setDraft, useDraft } from "../src/state/draft";
import { emptyGroupDraft, supportsWorktree } from "../src/state/groups";
import { homeOf, shortPath } from "../src/state/projectList";
import { pickerProjects, projectSearch } from "../src/state/projectPicker";
import { isFreeChatProject, type Project } from "../src/state/protocol";
import { currentClient } from "../src/state/runtime";
import { useSpaceProjects } from "../src/state/spaces";
import { Icon, T, Tap } from "../src/ui/primitives";
import { SearchField } from "../src/ui/Search";
import { radius, space, useTheme } from "../src/ui/theme";

const keyOf = (project: Project) => project.id;

function choose(project?: Project) {
  Keyboard.dismiss();
  const draft = getDraft();
  if (!project) beginFreeChat();
  else if (draft.projectId !== project.id) {
    setDraft({
      ...emptyGroupDraft,
      projectId: project.id,
      baseBranch: "",
      worktree: supportsWorktree(project) && (isFreeChatProject(draft.projectId) || draft.worktree),
    });
  }
  router.back();
}

const Choice = memo(function Choice({ project, selected, query, home }: {
  project?: Project;
  selected: boolean;
  query: string;
  home: string | null;
}) {
  const { colors } = useTheme();
  const title = project?.name ?? "Free chat";
  const detail = project ? shortPath(project.path, home) : "Start without a project";
  const ranges = query ? searchTextMatch(title, query)?.ranges : undefined;
  const icon = !project ? "text.bubble" : isGroupProject(project) ? "square.stack.3d.up" :
    project.is_git ? "arrow.triangle.branch" : "folder";
  return (
    <Tap label={title + ", " + detail} selected={selected} feedback="highlight"
      onPress={() => choose(project)}
      style={[styles.row, selected && { backgroundColor: colors.raised }]}>
      <View style={[styles.mark, { backgroundColor: selected ? colors.prominent : colors.raised }]}>
        <Icon name={icon} size={18} color={selected ? colors.onProminent : colors.secondary} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T variant="callout" numberOfLines={1} style={{ fontWeight: "600" }}>
          {ranges ? searchSegments(title, ranges).map((s, i) => s.matched
            ? <Text key={i} style={{ color: colors.accent }}>{s.text}</Text> : s.text) : title}
        </T>
        <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="middle">{detail}</T>
      </View>
      {selected && <Icon name="checkmark" size={18} color={colors.prominent} />}
    </Tap>
  );
});

export default function ProjectPicker() {
  const projects = useSpaceProjects();
  const { projectId } = useDraft();
  return <ProjectChoices projects={projects} projectId={projectId} home={homeOf(currentClient()?.info?.data_dir)} />;
}

// The space subscription also receives thread activity. Keep unrelated updates
// out of the search field and the virtual list while the sheet is open.
const ProjectChoices = memo(function ProjectChoices({ projects, projectId, home }: {
  projects: Project[];
  projectId: string;
  home: string | null;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const list = useRef<FlatList<Project>>(null);
  const [query, setQuery] = useState("");
  const rows = useMemo(() => pickerProjects(projects, projectId), [projects, projectId]);
  const search = useMemo(() => projectSearch(rows), [rows]);
  const term = query.trim();
  const shown = useMemo(() => search(term), [search, term]);
  const renderItem = useCallback<ListRenderItem<Project>>(({ item }) => (
    <Choice project={item} selected={item.id === projectId} home={home} query={term} />
  ), [projectId, home, term]);
  function changeQuery(next: string) {
    setQuery(next);
    list.current?.scrollToOffset({ offset: 0, animated: false });
  }
  function addProject() {
    Keyboard.dismiss();
    router.push("/add-project");
  }

  return (
    <View style={styles.body}>
      <View style={styles.toolbar}>
        <View style={{ flex: 1 }}>
          <SearchField value={query} onChangeText={changeQuery} placeholder="Find by name or path"
            onSubmit={() => { if (term && shown.length === 1) choose(shown[0]); }} />
        </View>
        <Tap label="Add project" onPress={addProject} style={[styles.add, { backgroundColor: colors.raised }]}>
          <Icon name="folder.badge.plus" size={21} color={colors.ink} />
        </Tap>
      </View>
      <FlatList
        ref={list}
        data={shown}
        keyExtractor={keyOf}
        renderItem={renderItem}
        initialNumToRender={10}
        maxToRenderPerBatch={6}
        windowSize={5}
        showsVerticalScrollIndicator={false}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: Platform.OS === "ios" ? insets.bottom + 12 : 12 }}
        ListHeaderComponent={
          <>
            {!term && <Choice selected={rows[0]?.id !== projectId} home={home} query="" />}
            {!!shown.length && (
              <View style={[styles.section, { borderTopColor: colors.line, borderTopWidth: term ? 0 : StyleSheet.hairlineWidth }]}>
                <T variant="footnote" tone="secondary" style={{ fontWeight: "600" }}>
                  {term ? "Results" : "Projects"} · {shown.length}
                </T>
              </View>
            )}
          </>
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <T variant="headline">{term ? "No matching projects" : "No projects in this space"}</T>
            <Tap label={term ? "Clear search" : "Add project"} onPress={term ? () => changeQuery("") : addProject}
              style={{ minHeight: 44, justifyContent: "center" }}>
              <T variant="callout" tone="accent">{term ? "Clear search" : "Add project"}</T>
            </Tap>
          </View>
        }
      />
    </View>
  );
});

const styles = StyleSheet.create({
  body: { flex: 1, alignSelf: "center", width: "100%", maxWidth: 640, paddingHorizontal: space.md },
  toolbar: { flexDirection: "row", gap: space.sm, paddingHorizontal: 4, paddingTop: 4, paddingBottom: space.md },
  add: { width: 46, minHeight: 46, alignItems: "center", justifyContent: "center", borderRadius: radius.sm },
  row: { flexDirection: "row", alignItems: "center", minHeight: 62, paddingHorizontal: 10, paddingVertical: 9, gap: space.md, borderRadius: radius.md },
  mark: { width: 34, height: 34, alignItems: "center", justifyContent: "center", borderRadius: radius.sm },
  section: { marginTop: 4, marginHorizontal: 10, paddingTop: 8, paddingBottom: 4 },
  empty: { alignItems: "center", padding: space.xl },
});
