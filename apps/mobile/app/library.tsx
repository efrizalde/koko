import { useDockInset } from "../src/ui/useDockInset";
import { beginFreeChat } from "../src/state/draft";
import { attentionItems } from "../../../packages/koko-client/src/threadAttention";
import { allThreadTags } from "../../../packages/koko-client/src/threadTags";
import Animated, { useAnimatedScrollHandler, useSharedValue } from "react-native-reanimated";
import { router, useLocalSearchParams } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, useWindowDimensions, View } from "react-native";
import { OlderDisclosure, ThreadListRow, type ThreadRowContext } from "../src/features/ThreadRows";
import { SpaceSwitcher, useSpaceMenuItems } from "../src/features/Spaces";
import { useLayout } from "../src/state/layout";
import { attentionSignals, dismissAttention, setOlderOpen, useListState } from "../src/state/listState";
import { providerDisplayName, type Thread } from "../src/state/protocol";
import { errorText, loadMoreThreads, omittedThreads, prefetchThreads, refreshAll, threadHasActivity, useApp } from "../src/state/runtime";
import { useThreadMessages } from "../src/state/useThreadMessages";
import { count as countLabel } from "../src/state/format";
import { useLists } from "../src/state/useLists";
import { progressOfLists, useLiveProgressVersion } from "../src/state/liveProgress";
import { useMachineMenuItems } from "../src/features/MachineFilter";
import { currentSpaceId, useSpaces } from "../src/state/spaces";
import { usePals } from "../src/state/pals";
import {
  comparisonLabels,
  DEFAULT_FILTER,
  emptyText,
  filterThreads,
  FILTERED_FIRST_PAGE,
  groupByProject,
  isFiltering,
  projectSection,
  SECTION_PAGE,
  sectionWindow,
  threadAgents,
  threadRows,
  threadShelves,
  THREAD_SCOPES,
  type ThreadFilter,
  type ThreadRow,
} from "../src/state/threadList";
import { HeaderActions } from "../src/ui/ActionMenu";
import { ListRow, ListSeparator, SectionHeader } from "../src/ui/List";
import type { MenuItem } from "../src/ui/menuModel";
import { Button, Empty, ErrorBanner } from "../src/ui/primitives";
import { PullRefresh } from "../src/ui/PullRefresh";
import { ListSearch } from "../src/ui/Search";
import { Segmented } from "../src/ui/Segmented";
import { CONTENT_MAX_WIDTH, space, useTheme } from "../src/ui/theme";
import { firstScreenRowCount, visibleRowCount } from "../src/ui/pushModel";
import { usePageSettled } from "../src/ui/usePageSettled";

type Item =
  | { kind: "header"; key: string; title: string; count?: number; projectId?: string; open?: boolean }
  | { kind: "row"; key: string; row: ThreadRow }
  | { kind: "more"; key: string; projectId: string; remaining: number; older?: boolean }
  | { kind: "older"; key: string; projectId: string; open: boolean };

/** Which project groups the reader folded, kept while the app runs. */
const foldedProjects: Record<string, boolean> = {};
/** How many "Show more" pages each project section (`id`) and its Older group (`older:id`) revealed, kept the same way. */
const shownPages: Record<string, number> = {};

/** Hairline between two thread rows; the list gives the neighbours, no lookup needed. */
function Separator({ leadingItem, trailingItem }: { leadingItem?: Item; trailingItem?: Item }) {
  return leadingItem?.kind === "row" && trailingItem?.kind === "row" ? <ListSeparator leading /> : null;
}

/** "Show more" under a project's threads: the next page, or what is left. */
const ShowMoreRow = memo(function ShowMoreRow({ remaining, onPress }: { remaining: number; onPress: () => void }) {
  const next = Math.min(remaining, SECTION_PAGE);
  return (
    <ListRow
      title={`Show ${next} more`}
      subtitle={remaining > next ? `${remaining} hidden` : undefined}
      subtitleLines={1}
      leading="chevron.down"
      label={`Show ${countLabel(next, "more thread")}`}
      onPress={onPress}
    />
  );
});

export default function Library() {
  const dockInset = useDockInset();
  const app = useApp();
  const lists = useLists();
  const progressVersion = useLiveProgressVersion();
  const progressOf = progressOfLists(lists);
  const machineMenu = useMachineMenuItems();
  const list = useListState();
  const pals = usePals();
  const palThreads = pals.threadIds;
  const palsSupported = !!pals.supported;
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const { search } = useLocalSearchParams<{ search?: string }>();
  const spaceMenu = useSpaceMenuItems();
  const { colors } = useTheme();
  const { regular } = useLayout();
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [folded, setFolded] = useState<Record<string, boolean>>(() => ({ ...foldedProjects }));
  const fold = useCallback((projectId: string, value: boolean) => {
    foldedProjects[projectId] = value;
    setFolded((old) => ({ ...old, [projectId]: value }));
  }, []);
  const [pages, setPages] = useState<Record<string, number>>(() => ({ ...shownPages }));
  const showMore = useCallback((projectId: string, older?: boolean) => {
    const key = older ? `older:${projectId}` : projectId || "flat";
    shownPages[key] = (shownPages[key] ?? 0) + 1;
    setPages((old) => ({ ...old, [key]: shownPages[key] }));
    // Past the threads the computer listed: its next page of older ones (#248).
    if (projectId && omittedThreads(projectId)) void loadMoreThreads(projectId).catch((e) => setError(errorText(e)));
  }, []);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  // Android push: draw chrome and the first screenful while the slide runs.
  // Rows past that, and their transcript prefetch, wait until it lands.
  // Settling is one-way, so a back swipe never folds the list back down.
  const { height: windowHeight } = useWindowDimensions();
  const firstScreen = firstScreenRowCount(windowHeight, 64, 180);
  const settled = usePageSettled();
  // On a wide layout the persistent sidebar is the thread list; this route is
  // redundant, so bounce back to the detail instead of showing a duplicate.
  useEffect(() => {
    if (regular) router.replace("/");
  }, [regular]);

  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const { messageHits, searching } = useThreadMessages(lists, filter.query, filter.archived);
  const top = useMemo(
    () => filterThreads({ threads: lists.threads, projects: lists.projects, spaceId, filter, messageHits, isWorking, progressOf, hidden: palThreads }),
    [lists.threads, lists.projects, spaceId, filter, messageHits, isWorking, progressVersion, palThreads],
  );
  const children = useMemo(() => Object.values(list.children), [list.children]);
  // Unfiltered, the list is inbox shelves (#436): Pinned, Running and Needs you
  // extracted above the project sections (Recent), so a project fold or page
  // can never hide a working or waiting thread. Search, archive and every
  // filter stay flat: one paged list, no shelves, no folds.
  const items = useMemo<Item[]>(() => {
    const filtering = isFiltering(filter);
    const signals = attentionSignals(list);
    const rowItems = (threads: readonly Thread[]) =>
      threadRows(threads, filter.archived ? [] : children, expanded, { now: Date.now() }).map(
        (row) => ({ kind: "row" as const, key: row.thread.id, row }),
      );
    if (filtering) {
      const { shown, remaining } = sectionWindow(top.length, pages.flat ?? 0, FILTERED_FIRST_PAGE);
      const out: Item[] = rowItems(top.slice(0, shown));
      if (remaining > 0) out.push({ kind: "more", key: "m:flat", projectId: "", remaining });
      return out;
    }
    const shelves = threadShelves(top, signals, isWorking, progressOf);
    const out: Item[] = [];
    const shelf = (key: string, title: string, threads: Thread[]) => {
      if (!threads.length) return;
      out.push({ kind: "header", key: `h:${key}`, title, count: threads.length });
      out.push(...rowItems(threads));
    };
    shelf("pinned", "Pinned", shelves.pinned);
    shelf("running", "Running", shelves.running);
    shelf("needs-you", "Needs you", shelves.needsYou);
    shelf("snoozed", "Snoozed", shelves.snoozed);
    if (shelves.recent.length)
      out.push({ kind: "header", key: "h:recent", title: "Recent", count: shelves.recent.length });
    for (const group of groupByProject(shelves.recent, lists.projects, list.projectOrder, progressOf)) {
      const open = !folded[group.projectId];
      out.push({
        kind: "header",
        key: `p:${group.projectId}`,
        title: group.name,
        count: group.threads.length,
        projectId: group.projectId,
        open,
      });
      if (open) {
        // Inactive threads wait in a folded Older group at the bottom of their project.
        const { recent, older } = projectSection(group.threads, false, signals);
        const { shown, remaining } = sectionWindow(recent.length, pages[group.projectId] ?? 0);
        out.push(...rowItems(recent.slice(0, shown)));
        // Settled threads the computer has not listed yet count too; "Show more" pages them in, under Older when
        // the project has one (they are its oldest).
        const omitted = omittedThreads(group.projectId);
        const hidden = remaining + (older.length ? 0 : omitted);
        if (hidden > 0)
          out.push({ kind: "more", key: `m:${group.projectId}`, projectId: group.projectId, remaining: hidden });
        if (older.length) {
          const olderOpen = !!list.olderOpen[group.projectId];
          out.push({ kind: "older", key: `o:${group.projectId}`, projectId: group.projectId, open: olderOpen });
          if (olderOpen) {
            const page = sectionWindow(older.length, pages[`older:${group.projectId}`] ?? 0);
            out.push(...rowItems(older.slice(0, page.shown)));
            if (page.remaining + omitted > 0)
              out.push({
                kind: "more",
                key: `mo:${group.projectId}`,
                projectId: group.projectId,
                remaining: page.remaining + omitted,
                older: true,
              });
          }
        }
      }
    }
    return out;
    // `app.omitted` changes with every page the computer lists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [top, children, expanded, filter, folded, pages, lists.projects, list, app.omitted, isWorking, progressVersion]);
  const visibleItems = useMemo(
    () => items.slice(0, visibleRowCount(items.length, firstScreen, settled)),
    [items, firstScreen, settled],
  );
  // The first rows' transcripts load ahead of a tap (#248).
  useEffect(() => {
    prefetchThreads(visibleItems.flatMap((item) => (item.kind === "row" ? [item.row.thread] : [])));
  }, [visibleItems]);

  const spaceThreads = useMemo(
    () => filterThreads({ threads: lists.threads, projects: lists.projects, spaceId, filter: DEFAULT_FILTER, isWorking, progressOf, hidden: palThreads }),
    [lists.threads, lists.projects, spaceId, isWorking, progressVersion, palThreads],
  );
  const attention = useMemo(() => attentionItems(spaceThreads, attentionSignals(list)), [spaceThreads, list]);
  const agents = useMemo(() => threadAgents(spaceThreads, filter.agent), [spaceThreads, filter.agent]);
  const tags = useMemo(() => allThreadTags(spaceThreads), [spaceThreads]);
  const agentName = filter.agent ? (providerDisplayName(filter.agent) ?? filter.agent) : undefined;

  const compareLabels = useMemo(() => comparisonLabels(lists.threads), [lists.threads]);
  const ctx = useMemo<ThreadRowContext>(
    () => ({
      variant: "list",
      query: filter.query,
      messageHits,
      projectName: (thread) => lists.projectLabelOf(thread),
      compareLabel: (thread) => compareLabels.get(thread.id),
      machine: lists.machineOfThread,
      activity: lists.activity,
      onToggleChildren: (id, open) => setExpanded((value) => ({ ...value, [id]: open })),
      onError: setError,
    }),
    [lists, filter.query, messageHits, compareLabels],
  );

  const offset = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      offset.set(event.contentOffset.y + (event.contentInset?.top ?? 0));
    },
  });
  const refreshingRef = useRef(false);
  const reload = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await refreshAll();
      setError("");
    } catch (e) {
      setError(errorText(e, "refresh your library"));
    } finally {
      setRefreshing(false);
      refreshingRef.current = false;
    }
  }, []);

  const menu: MenuItem[] = [
    ...machineMenu,
    ...spaceMenu,
    {
      title: "Agent",
      icon: "person.2",
      subtitle: agentName ?? "All agents",
      children: [
        { title: "All agents", checked: !filter.agent, onPress: () => setFilter((f) => ({ ...f, agent: null })) },
        ...agents.map<MenuItem>((kind) => ({
          title: providerDisplayName(kind) ?? kind,
          checked: filter.agent === kind,
          onPress: () => setFilter((f) => ({ ...f, agent: kind })),
        })),
      ],
    },
    ...(tags.length
      ? [
          {
            title: "Tag",
            icon: "tag" as const,
            subtitle: filter.tag ?? "All tags",
            children: [
              { title: "All tags", checked: !filter.tag, onPress: () => setFilter((f) => ({ ...f, tag: null })) },
              ...tags.map<MenuItem>((tag) => ({
                title: tag,
                checked: filter.tag === tag,
                onPress: () => setFilter((f) => ({ ...f, tag })),
              })),
            ],
          },
        ]
      : []),
    {
      title: "Show archived",
      icon: "archivebox.fill",
      checked: filter.archived,
      onPress: () => setFilter((f) => ({ ...f, archived: !f.archived, scope: "all" })),
    },
    ...(attention.length
      ? [{ title: "Mark all as read", icon: "envelope.open" as const, onPress: () => dismissAttention(attention.map((i) => i.thread)) }]
      : []),
    {
      title: "Go to",
      inline: true,
      children: [
        { title: "Projects", icon: "folder", onPress: () => router.push("/projects") },
        ...(palsSupported ? [{ title: "Pals", icon: "sparkle" as const, onPress: () => router.push("/pals") }] : []),
        { title: "Pull requests", icon: "arrow.triangle.pull", onPress: () => router.push("/pulls") },
        { title: "Schedules", icon: "calendar", onPress: () => router.push("/schedules") },
        {
          title: "Activity",
          icon: "waveform.path",
          subtitle: app.approvals.length ? `${app.approvals.length} waiting for you` : undefined,
          onPress: () => router.push("/activity"),
        },
        { title: "Resume a session", icon: "clock.arrow.circlepath", onPress: () => router.push("/sessions") },
      ],
    },
  ];

  const empty = emptyText(filter, agentName);
  const clear = () => setFilter((f) => ({ ...DEFAULT_FILTER, query: f.query }));

  return (
    <View style={{ flex: 1, backgroundColor: colors.page }}>
      <HeaderActions
        buttons={[
          { icon: "gearshape", label: "Settings", onPress: () => router.push("/settings") },
          { icon: "square.and.pencil", label: "New thread", onPress: () => { beginFreeChat(); router.dismissTo("/new-thread"); } },
        ]}
        menu={{ label: "More", items: menu }}
      />
      {Platform.OS === "ios" && (
        <ListSearch autoFocus={search === "1"} value={filter.query} onChangeText={(query) => setFilter((f) => ({ ...f, query }))} placeholder="Search threads and messages" />
      )}
      <PullRefresh offset={offset} refreshing={refreshing} onRefresh={reload} label="Refreshing threads">
        <Animated.FlatList
          onScroll={onScroll}
          scrollEventThrottle={16}
          data={visibleItems}
          keyExtractor={(item) => item.key}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            paddingBottom: dockInset || space["2xl"],
            maxWidth: CONTENT_MAX_WIDTH,
            width: "100%",
            alignSelf: "center",
            flexGrow: 1,
          }}
          ListHeaderComponent={
            <View style={{ paddingHorizontal: space.lg, gap: space.md, paddingTop: space.sm }}>
              {Platform.OS !== "ios" && (
                <ListSearch autoFocus={search === "1"} value={filter.query} onChangeText={(query) => setFilter((f) => ({ ...f, query }))} placeholder="Search threads and messages" />
              )}
              {filter.archived ? (
                <SectionHeader
                  first
                  title={agentName ? `Archived ${agentName} threads` : "Archived threads"}
                  action={{ title: "Done", label: "Show live threads", onPress: () => setFilter((f) => ({ ...f, archived: false })) }}
                />
              ) : (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <SpaceSwitcher />
                  <View style={{ flex: 1 }}>
                    <Segmented
                      compact
                      label="Show threads"
                      options={THREAD_SCOPES}
                      value={filter.scope}
                      onChange={(scope) => setFilter((f) => ({ ...f, scope }))}
                    />
                  </View>
                </View>
              )}
              {agentName && !filter.archived ? (
                <SectionHeader
                  first
                  title={`${agentName} only`}
                  action={{ title: "Show all", label: "Show every agent", onPress: () => setFilter((f) => ({ ...f, agent: null })) }}
                />
              ) : null}
              {filter.tag && !filter.archived ? (
                <SectionHeader
                  first={!agentName}
                  title={`Tagged ${filter.tag}`}
                  action={{ title: "Show all", label: "Show every tag", onPress: () => setFilter((f) => ({ ...f, tag: null })) }}
                />
              ) : null}
              <ErrorBanner error={error} onRetry={() => void reload()} />
            </View>
          }
          ItemSeparatorComponent={Separator}
          initialNumToRender={firstScreen}
          maxToRenderPerBatch={10}
          windowSize={7}
          renderItem={({ item, index }) =>
            item.kind === "more" ? (
              <ShowMoreRow remaining={item.remaining} onPress={() => showMore(item.projectId, item.older)} />
            ) : item.kind === "older" ? (
              <OlderDisclosure variant="list" open={item.open} onToggle={() => setOlderOpen(item.projectId, !item.open)} />
            ) : item.kind === "header" ? (
              <View style={{ paddingHorizontal: space.lg }}>
                <SectionHeader
                  title={item.title}
                  first={index === 0}
                  count={item.count}
                  open={item.projectId ? item.open : undefined}
                  onToggle={
                    item.projectId && !isFiltering(filter)
                      ? () => fold(item.projectId!, !!item.open)
                      : undefined
                  }
                />
              </View>
            ) : (
              <ThreadListRow row={item.row} ctx={ctx} />
            )
          }
          ListEmptyComponent={
            <Empty
              icon={filter.query ? "magnifyingglass" : filter.archived ? "archivebox.fill" : "text.bubble"}
              title={searching ? "Searching messages…" : empty.title}
              detail={searching ? undefined : empty.detail}
              action={
                isFiltering({ ...filter, query: "" }) ? (
                  <Button role="plain" size="medium" onPress={clear}>
                    Clear filters
                  </Button>
                ) : !filter.query ? (
                  <Button size="medium" icon="square.and.pencil" onPress={() => { beginFreeChat(); router.dismissTo("/new-thread"); }}>
                    Start a thread
                  </Button>
                ) : undefined
              }
            />
          }
        />
      </PullRefresh>
    </View>
  );
}
