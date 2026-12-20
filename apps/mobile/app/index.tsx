import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LinearGradient } from "expo-linear-gradient";
import { FlatList, ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { MachineTitle } from "../src/features/MachineFilter";
import { useSpaceMenuItems } from "../src/features/Spaces";
import { ActivityCard } from "../src/features/activity/ActivityCard";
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
import { glassDidScroll, useGlassTouch } from "../src/ui/LiquidLens";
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

function FeedCard({ entry }: { entry: ActivityEntry }) {
  const { thread } = entry;
  const { suggestions } = useFeedReplySuggestions(thread);
  function open() {
    warmPressedThread(thread.id);
    router.push({ pathname: "/thread/[id]", params: { id: thread.id } });
  }
  return (
    <ActivityCard
      thread={thread}
      sectionLabel={labels[entry.section]}
      suggestions={suggestions.map((s) => s.text)}
      onOpen={open}
    />
  );
}

function Feed() {
  const create = useGlassTouch();
  const app = useApp();
  const machines = useMachineView();
  const { answering, connected, reconnecting, reachable } = homeReach(app.status, machines.machines);
  const lists = useLists();
  const list = useListState();
  const machine = useMachineFilter();
  const spaceId = currentSpaceId(useSpaces());
  const spaceItems = useSpaceMenuItems();
  const prefs = useReplySuggestionSettings();
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<Filter>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [scrolled, setScrolled] = useState(false);
  const typing = useKeyboardState((state) => state.isVisible);
  const collapsed = useActivityDockCollapsed();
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
    setScrolled(false);
    setHeld(null);
    setActivityDockCollapsed(false);
    anchor.current = 0;
    feed.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);
  useEffect(reset, [scope, reset]);
  useFocusEffect(useCallback(() => subscribeActivityHome(reset), [reset]));
  function onScroll({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) {
    glassDidScroll();
    const y = Math.max(
      0,
      Math.min(
        nativeEvent.contentOffset.y,
        nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height,
      ),
    );
    if (y > 20 && !scrolled) setScrolled(true);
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
    <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}>
      <LinearGradient pointerEvents="none" colors={dark ? ["#14343E", "#0B1220", "#151A2F", "#143D49"] : ["#CDEDEB", "#F4F9FF", "#E5EAFF", "#D1F1F0"]}
        start={{ x: 0, y: 0 }} end={{ x: 0.8, y: 1 }} style={{ position: "absolute", inset: 0 }} />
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
      <View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexGrow: 1, justifyContent: "space-between", paddingHorizontal: 14 }}
        >
          {filters.map((key) => {
            const selected = filter === key;
            const text = labels[key] + (key === "all" ? "" : "  " + sections[key].count);
            return (
              <Tap
                key={key}
                label={text}
                selected={selected}
                onPress={() => (selected ? reset() : setFilter(key))}
                style={{ minHeight: 46, justifyContent: "center" }}
              >
                <View
                  style={{
                    backgroundColor: selected ? colors.ink : undefined,
                    borderRadius: radius.full,
                    paddingHorizontal: 13,
                    paddingVertical: 8,
                  }}
                >
                  <T
                    variant="footnote"
                    style={{ color: selected ? colors.background : colors.secondary, fontWeight: "600" }}
                  >
                    {text}
                  </T>
                </View>
              </Tap>
            );
          })}
        </ScrollView>
      </View>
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
        contentContainerStyle={{ padding: 14, gap: 12, paddingBottom: 178 + insets.bottom }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onScroll={onScroll}
        scrollEventThrottle={32}
        refreshing={refreshing}
        onRefresh={() => void load(true)}
        onEndReached={() => {
          if (scrolled && !error) void load(false);
        }}
        onEndReachedThreshold={0.6}
        renderItem={({ item, index }) => (
          <>
            <FeedCard entry={item} />
            {index === 1 && data.length > 2 && (
              <T variant="footnote" tone="secondary" style={{ textAlign: "center", marginVertical: 14 }}>
                ↓ Scroll to see all your threads
              </T>
            )}
          </>
        )}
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
      <LinearGradient
        pointerEvents="none"
        colors={dark ? ["#0D182500", "#0D1825FF", "#0D1825FF", "#0D182580"] : ["#E8F1FC00", "#E8F1FCFF", "#E8F1FCFF", "#E8F1FC90"]}
        locations={[0, 0.47, 0.65, 1]}
        style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: (collapsed || typing ? 92 : 172) + insets.bottom }}
      />
      {!typing && !collapsed && (
        <Animated.View
          {...create.events}
          entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)}
          exiting={FadeOut.duration(140).reduceMotion(ReduceMotion.System)}
          style={[create.style, {
            position: "absolute",
            bottom: 76 + insets.bottom,
            start: 0,
            end: 0,
            paddingHorizontal: 18,
            paddingVertical: 8,
          }]}
        >
          <Tap
            label="New thread"
            onPress={() => router.push("/new-thread")}
            style={{
              minHeight: 52,
              overflow: "hidden",
              backgroundColor: dark ? "#BAF677" : colors.accent,
              borderWidth: 1,
              borderColor: "#FFFFFF70",
              boxShadow: "0 5px 18px #06142B40",
              borderRadius: radius.full,
              flexDirection: "row",
              gap: 9,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <LinearGradient
              pointerEvents="none"
              colors={["#FFFFFF65", "#FFFFFF00", "#00000012"]}
              locations={[0, 0.33, 1]}
              style={{ position: "absolute", inset: 0 }}
            />
            <Icon name="square.and.pencil" size={20} color={dark ? "#10200A" : colors.onAccent} />
            <T variant="headline" style={{ color: dark ? "#10200A" : colors.onAccent }}>
              New thread
            </T>
          </Tap>
        </Animated.View>
      )}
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
