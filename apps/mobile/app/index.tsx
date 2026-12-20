import { router, useFocusEffect } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LinearGradient } from "expo-linear-gradient";
import { FlatList, ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated from "react-native-reanimated";
import { beginFreeChat } from "../src/state/draft";
import { MachineTitle } from "../src/features/MachineFilter";
import { useSpaceMenuItems } from "../src/features/Spaces";
import { ActivityCard, type ActivityCardProps } from "../src/features/activity/ActivityCard";
import { ActivityPills } from "../src/ui/ActivityPills";
import {
  subscribeActivityHome,
  setActivityDockCollapsed,
  useActivityDockCollapsed,
} from "../src/state/activityDock";
import {
  ACTIVITY_SECTIONS,
  activitySections,
  type ActivitySection,
  type ActivityEntry,
} from "../src/state/activitySections";
import { homeReach } from "../src/state/homeReach";
import { useLayout } from "../src/state/layout";
import { attentionSignals, useListState } from "../src/state/listState";
import { useMachineFilter } from "../src/state/machineFilter";
import { useFeedReplySuggestions, useReplySuggestionSettings } from "../src/state/replySuggestions";
import {
  errorText,
  loadMoreThreads,
  refreshAll,
  useApp,
  useMachineView,
  warmPressedThread,
} from "../src/state/runtime";
import { currentSpaceId, loadSpacesThroughNetwork, useSpaces } from "../src/state/spaces";
import { useLists } from "../src/state/useLists";
import { MenuButton } from "../src/ui/ActionMenu";
import { useGlassTouch } from "../src/ui/LiquidLens";
import { ActivitySurface } from "../src/ui/ActivitySurface";
import { Brand } from "../src/ui/Brand";
import { Icon, IconButton, T, Tap } from "../src/ui/primitives";
import { radius, space, useTheme } from "../src/ui/theme";
import NewThread from "./new-thread";

const labels = {
  all: "All",
  pinned: "Pinned",
  active: "Active",
  working: "Working",
  snoozed: "Snoozed",
  settled: "Settled",
};
type Filter = ActivitySection | "all";

const FeedCard = memo(function FeedCard(props: Omit<ActivityCardProps, "onOpen" | "suggestions">) {
  const { thread } = props;
  const { suggestions } = useFeedReplySuggestions(thread);
  function open() {
    warmPressedThread(thread.id);
    router.push({ pathname: "/thread/[id]", params: { id: thread.id } });
  }
  return (
    <ActivityCard
      {...props}
      suggestions={suggestions.map((s) => s.text)}
      onOpen={open}
    />
  );
});

// Keyboard and dock changes should update only the floating controls.
function FeedComposer() {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const typing = useKeyboardState((state) => state.isVisible && state.height > 0);
  const collapsed = useActivityDockCollapsed();
  const create = useGlassTouch();
  return (
    <>
      <LinearGradient
        pointerEvents="none"
        colors={dark ? ["#10141900", "#101419FF", "#101419FF", "#10141980"] : ["#F9FAFC00", "#F9FAFCFF", "#F9FAFCFF", "#F9FAFC90"]}
        locations={[0, 0.47, 0.65, 1]}
        style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: (collapsed || typing ? 92 : 172) + insets.bottom }}
      />
      {!typing && !collapsed && (
        <Animated.View
          {...create.events}
          style={[create.style, {
            position: "absolute",
            bottom: 82 + insets.bottom,
            left: 0,
            right: 0,
            paddingHorizontal: 18,
            paddingVertical: 8,
          }]}
        >
          <ActivitySurface variant="glass" style={{ borderRadius: 26 }}>
            <Tap
              label="New thread in Free chat"
              onPress={() => {
                beginFreeChat();
                router.push({ pathname: "/new-thread", params: { fromFeed: "1" } });
              }}
              style={{
                minHeight: 52,
                paddingHorizontal: 16,
                flexDirection: "row",
                gap: 10,
                alignItems: "center",
              }}
            >
              <Icon name="square.and.pencil" size={19} color={colors.secondary} />
              <T numberOfLines={1} tone="secondary" style={{ flex: 1 }}>
                Ask Koko to build something…
              </T>
              <Icon name="chevron.right" size={14} color={colors.secondary} />
            </Tap>
          </ActivitySurface>
        </Animated.View>
      )}
    </>
  );
}

function Feed() {
  const app = useApp();
  const machines = useMachineView();
  const { answering, connected, reconnecting, reachable } = homeReach(app.status, machines.machines);
  const lists = useLists();
  // Resolve the unfiltered machine and project once for all visible cards.
  const all = useLists(null);
  const summaries = useMemo(
    () => new Map(all.activity.map(item => [item.thread_id, item])),
    [all.activity],
  );
  const list = useListState();
  const machine = useMachineFilter();
  const spaceId = currentSpaceId(useSpaces());
  const spaceItems = useSpaceMenuItems();
  const prefs = useReplySuggestionSettings();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<Filter>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const scrolled = useRef(false);
  const feed = useRef<FlatList<ActivityEntry>>(null);
  const anchor = useRef(0);
  const loading = useRef(false);
  useFocusEffect(useCallback(() => () => setActivityDockCollapsed(false), []));
  useEffect(() => {
    if (!connected && answering) loadSpacesThroughNetwork();
  }, [connected, answering, machines.version]);
  const { sections } = useMemo(
    () =>
      activitySections({
        threads: lists.threads,
        projects: lists.projects,
        activity: lists.activity,
        spaceId,
        children: list.children,
        signals: attentionSignals(list),
        machineOf: (t) => lists.machineOfThread(t.id)?.machineId,
        omitted:
          machine && machine !== machines.machines.find((m) => m.isLocal)?.machineId
            ? undefined
            : app.omitted,
      }),
    [lists, list, spaceId, machine, machines.machines, app.omitted],
  );
  const ordered = useMemo(
    () =>
      filter === "all" ? ACTIVITY_SECTIONS.flatMap((s) => sections[s].entries) : sections[filter].entries,
    [filter, sections],
  );
  const scope = JSON.stringify([app.activeId, machine, spaceId, filter]);
  const [held, setHeld] = useState<{ scope: string; ids: string[] } | null>(null);
  // Hold positions while browsing, but always use fresh data for every action.
  const data = useMemo(() => {
    if (held?.scope !== scope) return ordered;
    const byId = new Map(ordered.map((e) => [e.thread.id, e]));
    const retained: ActivityEntry[] = [];
    for (const id of held.ids) {
      const entry = byId.get(id);
      if (entry) retained.push(entry);
      byId.delete(id);
    }
    return retained.concat([...byId.values()]);
  }, [ordered, held, scope]);
  const reset = useCallback(() => {
    scrolled.current = false;
    setHeld(null);
    setActivityDockCollapsed(false);
    anchor.current = 0;
    feed.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);
  useEffect(reset, [scope, reset]);
  useFocusEffect(useCallback(() => subscribeActivityHome(reset), [reset]));
  function onScroll({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) {
    const y = Math.max(
      0,
      Math.min(
        nativeEvent.contentOffset.y,
        nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height,
      ),
    );
    if (y > 20) scrolled.current = true;
    if (y <= 2 && held) setHeld(null);
    if (y > 8 && !held) setHeld({ scope, ids: ordered.map((e) => e.thread.id) });
    if (y <= 4 || Math.abs(y - anchor.current) > 24) {
      setActivityDockCollapsed(y > 40 && y > anchor.current);
      anchor.current = y;
    }
  }
  const more = filter === "settled" || filter === "all" ? sections.settled.omittedByProject[0] : undefined;
  async function load(refresh: boolean) {
    if (loading.current || !answering || (!refresh && !more)) return;
    loading.current = true;
    setRefreshing(refresh);
    setError("");
    try {
      if (refresh) {
        await refreshAll();
        reset();
      } else if (more) await loadMoreThreads(more.projectId);
    } catch (e) {
      setError(errorText(e));
    } finally {
      loading.current = false;
      setRefreshing(false);
    }
  }
  const filters: Filter[] = ["all", "active", "working", "settled"];
  if (!filters.includes(filter)) filters.unshift(filter);
  return (
    <View style={{ flex: 1, backgroundColor: colors.page, paddingTop: insets.top }}>

      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 10 }}>
        <Brand size={48} />
        {app.activeId && (
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <MachineTitle />
          </View>
        )}
        <View style={{ flex: 1 }} />
        <MenuButton
          label="Activity sections and reply settings"
          items={[
            {
              title: "Activity",
              inline: true,
              children: ACTIVITY_SECTIONS.map((s) => ({
                title: labels[s] + "  " + sections[s].count,
                checked: s === filter,
                onPress: () => setFilter(s),
              })),
            },
            ...spaceItems,
            {
              title: "Reply suggestions",
              children: [
                {
                  title: "Suggest replies",
                  checked: prefs.enabled,
                  onPress: () => prefs.setEnabled(!prefs.enabled),
                },
                {
                  title: "Learn my style on this device",
                  checked: prefs.personalization,
                  onPress: () => prefs.setPersonalization(!prefs.personalization),
                },
                {
                  title: "Reset learned style",
                  disabled: !prefs.profileSamples,
                  onPress: prefs.resetProfile,
                },
              ],
            },
            { title: "Mentions and requests", onPress: () => router.push("/activity") },
          ]}
        >
          <View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Icon name="slider.horizontal.3" size={21} color={colors.ink} />
          </View>
        </MenuButton>
        <IconButton name="gearshape" label="Settings" onPress={() => router.push("/settings")} />
      </View>
      <ActivityPills options={filters.map(key => ({ value: key, label: labels[key], count: key === "all" ? undefined : sections[key].count }))} value={filter} onChange={key => key === filter ? reset() : setFilter(key)} />
      {reconnecting && (
        <T tone="secondary" style={{ textAlign: "center" }}>
          Reconnecting…
        </T>
      )}
      {!reachable && (
        <Tap
          label="Open connections"
          onPress={() => router.push("/settings")}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <T tone="accent" style={{ textAlign: "center" }}>
            Offline · Open connections
          </T>
        </Tap>
      )}
      <FlatList
        automaticallyAdjustKeyboardInsets
        ref={feed}
        data={data}
        keyExtractor={(e) => e.thread.id}
        initialNumToRender={4}
        windowSize={5}
        contentContainerStyle={{ padding: 14, paddingTop: 10, gap: 12, paddingBottom: 190 + insets.bottom }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onScroll={onScroll}
        scrollEventThrottle={32}
        refreshing={refreshing}
        onRefresh={() => void load(true)}
        onEndReached={() => {
          if (scrolled.current && !error) void load(false);
        }}
        onEndReachedThreshold={0.6}
        renderItem={({ item, index }) => {
          const home = all.machineOfThread(item.thread.id);
          return (
            <>
              <FeedCard
                thread={item.thread}
                sectionLabel={labels[item.section]}
                project={all.projectLabelOf(item.thread)}
                summary={summaries.get(item.thread.id)}
                machineName={home?.name}
                offline={home?.offline}
              />
              {index === 1 && data.length > 2 && (
                <T variant="footnote" tone="secondary" style={{ textAlign: "center", marginVertical: 14 }}>
                  ↓ Scroll to see all your threads
                </T>
              )}
            </>
          );
        }}
        ListEmptyComponent={
          <ActivitySurface style={{ padding: space.lg }}>
            <T variant="headline">{filter === "all" ? "No threads yet" : "No threads in this section"}</T>
            <T tone="secondary">
              {filter === "all"
                ? "Start a thread to see its progress here."
                : "Choose All to see your other threads."}
            </T>
          </ActivitySurface>
        }
        ListFooterComponent={
          <>
            {!!error && <T>{error}</T>}
            {more && (
              <Tap
                label="Load older threads"
                onPress={() => void load(false)}
                style={{ minHeight: 48, justifyContent: "center" }}
              >
                <T tone="accent" style={{ textAlign: "center" }}>
                  Load older threads
                </T>
              </Tap>
            )}
          </>
        }
      />
      <FeedComposer />
    </View>
  );
}

export default function Home() {
  const { regular } = useLayout();
  const app = useApp();
  const { machines } = useMachineView();
  if (regular || (!app.activeId && !homeReach(app.status, machines).reachable)) return <NewThread />;
  return <Feed />;
}
