import { allowDestination, allowEntry } from "../ui/ConnectionGate";
import { attentionItems } from "../../../../packages/koko-client/src/threadAttention";
import { allThreadTags } from "../../../../packages/koko-client/src/threadTags";
import { BlurView } from "expo-blur";
import { router, useGlobalSearchParams, usePathname } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { Platform, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLayout } from "../state/layout";
import { attentionSignals, dismissAttention, setOlderOpen, useListState } from "../state/listState";
import { isFreeChatProject, providerDisplayName, type Thread } from "../state/protocol";
import { setDraft } from "../state/draft";
import { threadHasActivity, useApp } from "../state/runtime";
import { useThreadMessages } from "../state/useThreadMessages";
import { useLists } from "../state/useLists";
import { progressOfLists, useLiveProgressVersion } from "../state/liveProgress";
import { currentSpaceId, useSpaces } from "../state/spaces";
import { useTasks } from "../state/tasks";
import { usePals } from "../state/pals";
import { activitySummary } from "../state/tasksModel";
import { count as countLabel } from "../state/format";
import {
  comparisonLabels,
  DEFAULT_FILTER,
  emptyText,
  filterThreads,
  groupByProject,
  isFiltering,
  projectSection,
  threadAgents,
  threadRows,
  threadShelves,
  THREAD_SCOPES,
  type ThreadFilter,
  type ThreadRow,
} from "../state/threadList";
import { MenuButton } from "../ui/ActionMenu";
import { Brand } from "../ui/Brand";
import { useWindowControlsInset } from "../ui/ChromeBar";
import { useMaterial } from "../ui/useMaterial";
import { ListSurface, SectionHeader } from "../ui/List";
import type { MenuItem } from "../ui/menuModel";
import { Empty, Icon, IconButton, T, Tap } from "../ui/primitives";
import { haptics } from "../ui/haptics";
import { SpaceTile } from "../ui/SpaceTile";
import { inputSelection, maxScale, radius, space, useTheme, useType } from "../ui/theme";
import { useMachineMenuItems } from "./MachineFilter";
import { useSpaceMenuItems } from "./Spaces";
import { OlderDisclosure, ThreadListRow, type ThreadRowContext } from "./ThreadRows";

const MAX_PROJECT_THREADS = 8;

/** The first `MAX_PROJECT_THREADS` top-level rows with their children, unless `all`; `hidden` counts the top-level rest. */
function capRows(rows: readonly ThreadRow[], all: boolean): { shown: readonly ThreadRow[]; hidden: number } {
  if (all) return { shown: rows, hidden: 0 };
  let counted = 0;
  const shown = rows.filter((row) => (row.depth === 0 ? ++counted <= MAX_PROJECT_THREADS : counted <= MAX_PROJECT_THREADS));
  return { shown, hidden: rows.filter((row) => row.depth === 0).length - shown.filter((row) => row.depth === 0).length };
}

/** "Show 4 more" under a capped run of rows. */
function ShowMoreLink({ hidden, onPress }: { hidden: number; onPress: () => void }) {
  return (
    <Tap
      label={`Show ${countLabel(hidden, "more thread")}`}
      feedback="highlight"
      onPress={onPress}
      style={{ paddingStart: 12, minHeight: 32, justifyContent: "center", borderRadius: 9 }}
    >
      <T variant="caption" tone="accent">
        Show {hidden} more
      </T>
    </Tap>
  );
}

/** Rows sit 8 pt in from the sidebar edges so a selection reads as a rounded pill. */
const ROW_INSET = space.sm;

/**
 * iPadOS sidebar material: system chrome blur on iOS, an opaque tint
 * elsewhere. Reduce Transparency or Increase Contrast (see `useMaterial`)
 * forces the opaque fill on iOS too, with a defined edge where the sidebar
 * meets the content beside it.
 */
function SidebarMaterial() {
  const { colors, dark } = useTheme();
  const material = useMaterial();
  if (Platform.OS === "ios" && material.blur)
    return <BlurView tint="systemChromeMaterial" intensity={100} style={StyleSheet.absoluteFill} />;
  return (
    <>
      <View style={[StyleSheet.absoluteFill, { backgroundColor: dark ? colors.surface : colors.grouped }]} />
      {material.edge && (
        <View
          pointerEvents="none"
          style={{ position: "absolute", end: 0, top: 0, bottom: 0, width: 1, backgroundColor: colors.muted }}
        />
      )}
    </>
  );
}

/**
 * The sidebar's title: the active space when there are two or more, else the wordmark.
 * Its menu switches computers and spaces, like Home's title and space chip.
 */
function SidebarTitle() {
  const { colors } = useTheme();
  const s = useSpaces();
  const computers = useMachineMenuItems();
  const spaces = useSpaceMenuItems();
  const items = [...computers, ...spaces];
  const active = s.spaces.find((x) => x.id === currentSpaceId(s));
  const content = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.sm }}>
      {active && s.spaces.length > 1 ? <SpaceTile space={active} size={22} /> : <Brand size={20} />}
      <T variant="headline" numberOfLines={1} style={{ flexShrink: 1, fontSize: 18 }}>
        {active && s.spaces.length > 1 ? active.name : "Koko"}
      </T>
      {items.length ? <Icon name="chevron.up.chevron.down" size={12} color={colors.muted} /> : null}
    </View>
  );
  if (!items.length) return content;
  return (
    <MenuButton
      items={items}
      label={active ? `Space: ${active.name}. Filter by machine or switch space` : "Filter by machine or switch space"}
      radius={radius.md}
      style={{ flexShrink: 1 }}
    >
      <View style={{ borderRadius: radius.md }}>{content}</View>
    </MenuButton>
  );
}

/** The sidebar's search, at the original tablet size (129bd40): a 40 pt raised field with footnote text. */
function SidebarSearch({ value, onChangeText }: { value: string; onChangeText: (text: string) => void }) {
  const { colors } = useTheme();
  const typography = useType();
  const input = useRef<TextInput>(null);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 40, paddingStart: 11, borderRadius: 13, backgroundColor: colors.raised }}>
      <Icon name="magnifyingglass" size={15} color={colors.secondary} />
      <TextInput
        ref={input}
        value={value}
        onChangeText={onChangeText}
        placeholder="Search threads and messages"
        placeholderTextColor={colors.muted}
        {...inputSelection(colors)}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        accessibilityLabel="Search threads and messages"
        maxFontSizeMultiplier={maxScale("footnote")}
        underlineColorAndroid="transparent"
        style={[typography.footnote, { flex: 1, color: colors.ink, paddingVertical: 8 }]}
      />
      {value ? (
        <Tap
          label="Clear search"
          feedback="none"
          onPress={() => {
            onChangeText("");
            input.current?.focus();
          }}
          style={{ alignItems: "center", minHeight: 40, minWidth: 40 }}
        >
          <Icon name="xmark.circle" size={15} color={colors.muted} />
        </Tap>
      ) : (
        <View style={{ width: 11 }} />
      )}
    </View>
  );
}

/** A filter chip of the original tablet sidebar: the chosen one is an ink pill, the rest sit on `raised`. */
function SidebarChip({ title, selected, onPress }: { title: string; selected: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={title}
      selected={selected}
      onPress={() => {
        haptics.select();
        onPress();
      }}
      hitSlop={{ top: 5, bottom: 5 }}
      style={{ minHeight: 34, minWidth: 0, paddingHorizontal: 12, borderRadius: radius.full, justifyContent: "center", backgroundColor: selected ? colors.ink : colors.raised }}
    >
      <T variant="footnote" tone={selected ? "inverse" : "secondary"} numberOfLines={1}>
        {title}
      </T>
    </Tap>
  );
}

/** A project group's header in the sidebar: folder, name, count, and a chevron that folds the group. */
function GroupHeader({ name, count, open, onToggle }: { name: string; count: number; open: boolean; onToggle?: () => void }) {
  const { colors } = useTheme();
  const content = (
    <>
      <Icon name={open ? "folder.fill" : "folder"} size={14} color={colors.secondary} />
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }} accessibilityRole="header">
        {name}
      </T>
      <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"], flex: 1 }}>
        {count}
      </T>
      {onToggle ? <Icon name={open ? "chevron.down" : "chevron.right"} size={10} color={colors.muted} /> : null}
    </>
  );
  const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm, paddingHorizontal: space.sm, minHeight: 32, borderRadius: 9 };
  if (!onToggle) return <View style={style}>{content}</View>;
  return (
    <Tap label={`${name}, ${countLabel(count, "thread")}`} expanded={open} feedback="highlight" onPress={onToggle} style={style}>
      {content}
    </Tap>
  );
}

/** A shelf header (Pinned, Running, Needs you, Recent): a label and its count, never a fold. */
function ShelfHeader({ name, count }: { name: string; count: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, minHeight: 32 }}>
      <T variant="footnote" tone="secondary" numberOfLines={1} accessibilityRole="header">
        {name}
      </T>
      <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
        {count}
      </T>
    </View>
  );
}

type NavIcon = "checklist" | "doc.text" | "folder" | "sparkle" | "waveform.path" | "gearshape";

/**
 * A destination row at iPadOS sidebar density: 40 pt at the default text size (it grows with Dynamic Type), the icon
 * in a 24 pt column 8 pt from the label, so the threads get the height. Same icons, type and selection pill as the
 * list rows; the icon lines up with the search field and the thread filter.
 */
function SidebarNavRow({ title, icon, meta, selected, onPress }: { title: string; icon: NavIcon; meta?: string; selected: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap
      label={meta ? `${title}, ${meta}` : title}
      selected={selected}
      feedback="highlight"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 40,
        paddingVertical: 6,
        paddingHorizontal: space.sm,
        borderRadius: radius.md,
        backgroundColor: selected ? colors.accentSoft : "transparent",
      }}
    >
      <View style={{ width: 24, alignItems: "center" }}>
        <Icon name={icon} size={20} color={selected ? colors.accent : colors.secondary} />
      </View>
      <T variant="body" tone={selected ? "accent" : "ink"} numberOfLines={1} style={[{ flex: 1 }, selected ? { fontWeight: "600" } : null]}>
        {title}
      </T>
      {meta ? (
        <T variant="subhead" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
          {meta}
        </T>
      ) : null}
    </Tap>
  );
}

// The persistent threads rail beside the detail on wide layouts. The shell owns
// the collapse/resize animation; this always fills its column.
export function Sidebar() {
  const app = useApp();
  const lists = useLists();
  const progressVersion = useLiveProgressVersion();
  const progressOf = progressOfLists(lists);
  const list = useListState();
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const taskActivity = activitySummary(useTasks().tasks);
  const pals = usePals();
  const palThreads = pals.threadIds;
  const { colors, homeStyle } = useTheme();
  const { toggleSidebar } = useLayout();
  const insets = useSafeAreaInsets();
  const controls = useWindowControlsInset();
  const pathname = usePathname();
  const activeId = useGlobalSearchParams<{ id?: string }>().id;
  const [filter, setFilter] = useState<ThreadFilter>(DEFAULT_FILTER);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // New Thread starts in the current scope (desktop Option A): the viewed thread's
  // project first; a free-chat thread falls through to Home's Space default.
  const newThread = useCallback(() => {
    if (!allowEntry("new-thread")) return;
    const viewed = pathname.startsWith("/thread/") && activeId
      ? lists.threads.find((t) => t.id === activeId) ?? Object.values(list.children).find((t) => t.id === activeId)
      : undefined;
    if (viewed && !isFreeChatProject(viewed.project_id)) setDraft({ projectId: viewed.project_id });
    if (homeStyle === "minima") router.navigate("/new-thread");
    else router.navigate("/");
  }, [homeStyle, pathname, activeId, lists.threads, list.children]);
  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const { messageHits, searching } = useThreadMessages(lists, filter.query, filter.archived);
  const top = useMemo(
    () => filterThreads({ threads: lists.threads, projects: lists.projects, spaceId, filter, messageHits, isWorking, progressOf, hidden: palThreads }),
    [lists.threads, lists.projects, spaceId, filter, messageHits, isWorking, progressVersion, palThreads],
  );
  const filteringNow = isFiltering(filter);
  // Unfiltered, shelves (#436) sit above the project sections (Recent); search,
  // archive and filters stay flat. The same model Home's overview counts.
  const shelves = useMemo(
    () => (filteringNow ? null : threadShelves(top, attentionSignals(list), isWorking, progressOf)),
    [filteringNow, top, list, isWorking, progressVersion],
  );
  const groups = useMemo(
    () => (shelves ? groupByProject(shelves.recent, lists.projects, list.projectOrder, progressOf) : []),
    [shelves, lists.projects, list.projectOrder, progressVersion],
  );
  const children = useMemo(() => Object.values(list.children), [list.children]);
  const live = useMemo(
    () => filterThreads({ threads: lists.threads, projects: lists.projects, spaceId, filter: DEFAULT_FILTER, isWorking, progressOf, hidden: palThreads }),
    [lists.threads, lists.projects, spaceId, isWorking, progressVersion, palThreads],
  );
  const attention = useMemo(() => attentionItems(live, attentionSignals(list)), [live, list]);
  const agents = useMemo(() => threadAgents(live, filter.agent), [live, filter.agent]);
  const tags = useMemo(() => allThreadTags(live), [live]);
  const agentName = filter.agent ? (providerDisplayName(filter.agent) ?? filter.agent) : undefined;
  const filtering = filteringNow;
  const signals = useMemo(() => attentionSignals(list), [list]);

  const compareLabels = useMemo(() => comparisonLabels(lists.threads), [lists.threads]);
  const ctx = useMemo<ThreadRowContext>(
    () => ({
      variant: "sidebar",
      query: filter.query,
      messageHits,
      activeId,
      projectName: (thread) => lists.projectLabelOf(thread),
      compareLabel: (thread) => compareLabels.get(thread.id),
      machine: lists.machineOfThread,
      activity: lists.activity,
      onToggleChildren: (id, open) => setExpanded((value) => ({ ...value, [id]: open })),
    }),
    [activeId, lists, filter.query, messageHits, compareLabels],
  );

  // Shelf and flat rows sit outside a project group, so their subtitle names the project.
  const shelfCtx = useMemo<ThreadRowContext>(() => ({ ...ctx, showProject: true }), [ctx]);

  const menu: MenuItem[] = [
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
    ...(attention.length
      ? [{ title: "Mark all as read", icon: "envelope.open" as const, onPress: () => dismissAttention(attention.map((i) => i.thread)) }]
      : []),
    { title: "Schedules", icon: "calendar", onPress: () => { if (allowDestination("/schedules")) router.navigate("/schedules"); } },
    { title: "Resume a session", icon: "clock.arrow.circlepath", onPress: () => { if (allowDestination("/sessions")) router.navigate("/sessions"); } },
  ];

  // Settings is not a place in the list: it sits in the sidebar's footer, below the threads.
  const nav: { title: string; icon: NavIcon; path: string; meta?: string }[] = [
    ...(pals.supported ? [{ title: "Pals", icon: "sparkle" as const, path: "/pals" }] : []),
    { title: "Tasks", icon: "checklist", path: "/todo", meta: taskActivity || undefined },
    { title: "Notes", icon: "doc.text", path: "/notes" },
    { title: "Projects", icon: "folder", path: "/projects" },
    { title: "Activity", icon: "waveform.path", path: "/activity", meta: app.approvals.length ? String(app.approvals.length) : undefined },
  ];
  const empty = emptyText(filter, agentName);

  return (
    <View style={{ flex: 1, width: "100%" }}>
      <SidebarMaterial />
      {/* Rows rest on the material itself. An opaque lift colour here became every row's resting fill on iOS, and the
          rounded inset of each stacked row then scalloped the list's edges; a selected row still draws its pill. */}
      <ListSurface color="transparent">
        <View
          style={{
            paddingTop: insets.top + space.sm,
            paddingBottom: 6,
            paddingStart: Math.max(space.sm, controls),
            paddingEnd: space.xs,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.xs,
          }}
        >
          <SidebarTitle />
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <IconButton name="square.and.pencil" label="New thread" onPress={newThread} />
            <IconButton name="sidebar.leading" label="Hide sidebar" onPress={toggleSidebar} />
          </View>
        </View>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: space.lg }}
        >
          <View style={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: space.sm }}>
            <SidebarSearch value={filter.query} onChangeText={(query) => setFilter((f) => ({ ...f, query }))} />
          </View>
          <View style={{ paddingHorizontal: ROW_INSET }}>
            {nav.map((item) => (
              <SidebarNavRow
                key={item.path}
                title={item.title}
                icon={item.icon}
                meta={item.meta}
                selected={pathname === item.path}
                onPress={() => { if (allowDestination(item.path)) router.navigate(item.path as never); }}
              />
            ))}
          </View>
          <View style={{ paddingHorizontal: 10, paddingTop: space.sm, paddingBottom: 6, gap: space.sm }}>
            {/* The original tablet sidebar's chips: All, Working, Pinned and Archived, then the rest of the filters. */}
            <View accessibilityRole="tablist" accessibilityLabel="Show threads" style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {THREAD_SCOPES.map((option) => (
                <SidebarChip
                  key={option.value}
                  title={option.label}
                  selected={!filter.archived && filter.scope === option.value}
                  onPress={() => setFilter((f) => ({ ...f, archived: false, scope: option.value }))}
                />
              ))}
              <SidebarChip title="Archived" selected={filter.archived} onPress={() => setFilter((f) => ({ ...f, archived: !f.archived, scope: "all" }))} />
              <MenuButton items={menu} title="Threads" label="Thread filters" icon="line.3.horizontal.decrease.circle" />
            </View>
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
          </View>
          {shelves
            ? (
                [
                  ["Pinned", shelves.pinned],
                  ["Running", shelves.running],
                  ["Needs you", shelves.needsYou],
                  ["Snoozed", shelves.snoozed],
                ] as const
              )
                .filter(([, threads]) => threads.length > 0)
                .map(([name, threads]) => (
                  <View key={name} style={{ paddingHorizontal: 10, marginBottom: 6 }}>
                    <ShelfHeader name={name} count={threads.length} />
                    {threadRows(threads, children, expanded, { now: Date.now(), activeId }).map((row) => (
                      <ThreadListRow key={row.thread.id} row={row} ctx={shelfCtx} />
                    ))}
                  </View>
                ))
            : null}
          {shelves && shelves.recent.length > 0 ? (
            <View style={{ paddingHorizontal: 10 }}>
              <ShelfHeader name="Recent" count={shelves.recent.length} />
            </View>
          ) : null}
          {!shelves
            ? (() => {
                const rows = threadRows(top, filter.archived ? [] : children, expanded, { now: Date.now(), activeId });
                const { shown, hidden } = capRows(rows, !!showAll.flat);
                return (
                  <View style={{ paddingHorizontal: 10, marginBottom: 6 }}>
                    {shown.map((row) => (
                      <ThreadListRow key={row.thread.id} row={row} ctx={shelfCtx} />
                    ))}
                    {hidden > 0 ? (
                      <ShowMoreLink hidden={hidden} onPress={() => setShowAll((value) => ({ ...value, flat: true }))} />
                    ) : null}
                  </View>
                );
              })()
            : null}
          {groups.map((group) => {
            const open = filtering || !collapsed[group.projectId] || group.threads.some((t) => t.id === activeId);
            // Inactive threads wait in a folded Older group at the bottom; a filter lists them with the rest.
            const { recent, older } = projectSection(group.threads, filtering, signals);
            const rows = threadRows(recent, filter.archived ? [] : children, expanded, { now: Date.now(), activeId });
            const { shown, hidden } = capRows(rows, !!showAll[group.projectId] || filtering);
            const olderKey = `older:${group.projectId}`;
            const olderOpen = older.length > 0 && (!!list.olderOpen[group.projectId] || older.some((t) => t.id === activeId));
            const olderRows = olderOpen
              ? capRows(threadRows(older, children, expanded, { now: Date.now(), activeId }), !!showAll[olderKey])
              : null;
            return (
              <View key={group.projectId} style={{ paddingHorizontal: 10, marginBottom: 6 }}>
                <GroupHeader
                  name={group.name}
                  count={group.threads.length}
                  open={open}
                  {...(filtering ? {} : { onToggle: () => setCollapsed((c) => ({ ...c, [group.projectId]: open })) })}
                />
                {open && shown.map((row) => <ThreadListRow key={row.thread.id} row={row} ctx={ctx} />)}
                {open && hidden > 0 ? (
                  <ShowMoreLink hidden={hidden} onPress={() => setShowAll((value) => ({ ...value, [group.projectId]: true }))} />
                ) : null}
                {open && older.length > 0 ? (
                  <OlderDisclosure variant="sidebar" open={olderOpen} onToggle={() => setOlderOpen(group.projectId, !olderOpen)} />
                ) : null}
                {open && olderRows ? olderRows.shown.map((row) => <ThreadListRow key={row.thread.id} row={row} ctx={ctx} />) : null}
                {open && olderRows && olderRows.hidden > 0 ? (
                  <ShowMoreLink hidden={olderRows.hidden} onPress={() => setShowAll((value) => ({ ...value, [olderKey]: true }))} />
                ) : null}
              </View>
            );
          })}
          {top.length === 0 ? (
            <Empty variant="inline" title={searching ? "Searching messages…" : `${empty.title}.`} />
          ) : null}
        </ScrollView>
        <View
          style={{
            paddingHorizontal: ROW_INSET,
            paddingTop: space.xs,
            paddingBottom: Math.max(insets.bottom, space.sm),
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: colors.line,
          }}
        >
          <SidebarNavRow title="Settings" icon="gearshape" selected={pathname === "/settings"} onPress={() => router.navigate("/settings")} />
        </View>
      </ListSurface>
    </View>
  );
}
