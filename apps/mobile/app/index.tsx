import { PullRefresh, usePullOffset } from "../src/ui/PullRefresh";
import { allowEntry, useMachineAccess } from "../src/ui/ConnectionGate";
import { AppState, BackHandler, type ViewToken } from "react-native";
import { confirm } from "../src/ui/Alert";
import { router, useFocusEffect } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BlurTargetView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { FlatList, ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { useAnimatedStyle, useSharedValue, withTiming, withSpring, useReducedMotion, FadeIn } from "react-native-reanimated";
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
  homeActivityOrder,
  type ActivitySection,
  type ActivityEntry,
} from "../src/state/activitySections";
import { homeReach } from "../src/state/homeReach";
import { usePalThreadIds } from "../src/state/pals";
import { useLayout } from "../src/state/layout";
import { attentionSignals, useListState } from "../src/state/listState";
import { useMachineFilter } from "../src/state/machineFilter";
import { useFeedReplySuggestions, useReplySuggestionSettings } from "../src/state/replySuggestions";
import {
  errorText,
  loadMoreThreads,
  prefetchThreads,
  refreshAll,
  useApp,
  useMachineView,
} from "../src/state/runtime";
import { currentSpaceId, loadSpacesThroughNetwork, useSpaces } from "../src/state/spaces";
import { useLists } from "../src/state/useLists";
import { MenuButton } from "../src/ui/ActionMenu";
import { useGlassTouch } from "../src/ui/LiquidLens";
import { ActivitySurface, GlassTarget } from "../src/ui/ActivitySurface";
import { Brand } from "../src/ui/Brand";
import { COMPOSER_BOTTOM, COMPOSER_HEIGHT } from "../src/ui/dockLayout";
import { PalMessage } from "../src/ui/KokoPal";
import { Button, Icon, IconButton, T, Tap } from "../src/ui/primitives";
import { radius, space, useTheme } from "../src/ui/theme";
import { MinimaConnection, MinimaHome } from "../src/features/MinimaHome";
import NewThread from "./new-thread";

const labels = {
  all: "All",
  pinned: "Pinned",
  active: "Active",
  working: "Working",
  snoozed: "Snoozed",
  settled: "Settled",
};
const sectionIcons = { pinned: "pin", active: "bolt", working: "clock", snoozed: "moon.zzz", settled: "checkmark.circle" } as const;
type Filter = ActivitySection | "all";

const FeedCard = memo(function FeedCard(props: Omit<ActivityCardProps, "suggestions">) {
  const { thread } = props;
  const { suggestions } = useFeedReplySuggestions(thread, { max: 4 });
  // Keep binary prompts compact. Preserve explicit alternatives and their order.
  const reply = thread.latest_reply_preview ?? "";
  const limit = /\b(?:or|atau)\b|(?:^|\n)\s*(?:[-*]|\d+[.)])\s/i.test(reply) ? 4 : 2;
  return (
    <ActivityCard
      {...props}
      suggestions={suggestions.slice(0, limit).map((s) => s.text)}
    />
  );
});

// Keyboard and dock changes should update only the floating controls.
function FeedComposer({ empty }: { empty: boolean }) {
  const { regular } = useLayout();
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const typing = useKeyboardState((state) => state.isVisible && state.height > 0);
  const collapsed = useActivityDockCollapsed();
  const create = useGlassTouch();
  const hidden = collapsed || typing;
  const show = useSharedValue(hidden ? 0 : 1);
  useEffect(() => {
    show.value = hidden ? withTiming(0, { duration: 145 })
      : withSpring(1, { stiffness: 360, damping: 32 });
  }, [hidden, show]);
  const motion = useAnimatedStyle(() => ({
    opacity: show.value,
    transform: [{ translateY: (1 - show.value) * 22 }, { scale: 0.96 + show.value * 0.04 }],
  }));
  return (
    <Animated.View
      pointerEvents={hidden ? "none" : "box-none"}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      style={[motion, { position: "absolute", bottom: (regular ? space.md : COMPOSER_BOTTOM) + insets.bottom, left: 18, right: 18 }]}
    >
      <Animated.View {...create.events} style={create.style}>
        <ActivitySurface variant="glass" floating style={{ borderRadius: 26 }}>
          <Tap
            label="New thread in Free chat"
            onPress={() => {
              if (!allowEntry("new-thread")) return;
              beginFreeChat();
              router.push({ pathname: "/new-thread", params: { fromFeed: "1" } });
            }}
            style={{
              minHeight: COMPOSER_HEIGHT,
              // Keep scrolling card text from bleeding through the prompt.
              backgroundColor: dark ? "#192129DB" : "#F9FAFCE0",
              paddingHorizontal: 16,
              flexDirection: "row",
              gap: 10,
              alignItems: "center",
            }}
          >
            <Icon name="square.and.pencil" size={19} color={empty ? colors.prominent : colors.secondary} />
            <T numberOfLines={1} tone={empty ? "ink" : "secondary"} style={{ flex: 1 }}>
              {empty ? "Start your first thread" : "Ask Koko to build something…"}
            </T>
            <Icon name="chevron.right" size={14} color={colors.secondary} />
          </Tap>
        </ActivitySurface>
      </Animated.View>
    </Animated.View>
  );
}

function Feed({ live, minima = false }: { live: boolean; minima?: boolean }) {
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  const reduced = useReducedMotion();
  const [height, setHeight] = useState(0);
  const [browsing, setBrowsing] = useState(false);
  const landing = minima ? height : 0;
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
  const spaces = useSpaces();
  const spaceId = currentSpaceId(spaces);
  const switchable = spaces.supported && spaces.spaces.length > 1;
  const spaceItems = useSpaceMenuItems();
  const prefs = useReplySuggestionSettings();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<Filter>("all");
  const scroll = usePullOffset();
  const feedTarget = useRef<View>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const scrolled = useRef(false);
  // One lock across all cards, including taps queued before the stack starts transitioning.
  const openingThread = useRef(false);
  useFocusEffect(useCallback(() => {
    openingThread.current = false;
    return () => { openingThread.current = true; };
  }, []));
  const openThread = useCallback<ActivityCardProps["onOpen"]>((thread) => {
    if (openingThread.current) return;
    if (!allowEntry("thread/[id]")) return;
    openingThread.current = true;
    router.push({ pathname: "/thread/[id]", params: { id: thread.id, fromFeed: "1" } });
  }, []);
  const cloud = prefs.enabled && prefs.model !== "on-device";
  const [visible, setVisible] = useState<Set<string>>(new Set());
  const [foreground, setForeground] = useState(false);
  useFocusEffect(useCallback(() => {
    setForeground(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", status => setForeground(status === "active"));
    return () => { subscription.remove(); setForeground(false); };
  }, []));
  const viewability = useRef({ itemVisiblePercentThreshold: 40 }).current;
  const onVisible = useCallback(({ viewableItems }: { viewableItems: ViewToken<ActivityEntry>[] }) => {
    setVisible(new Set(viewableItems.map(token => token.item.thread.id)));
  }, []);
  // Reuse the bounded list queue. A fast fling should not fetch every card it crosses.
  useEffect(() => {
    if (!foreground || !answering || !visible.size) return;
    const timer = setTimeout(() => prefetchThreads(Array.from(visible, id => ({ id }))), 180);
    return () => clearTimeout(timer);
  }, [foreground, answering, visible]);
  const feed = useRef<FlatList<ActivityEntry>>(null);
  const anchor = useRef(0);
  const loading = useRef(false);
  useFocusEffect(useCallback(() => () => setActivityDockCollapsed(false), []));
  useEffect(() => {
    if (!connected && answering) loadSpacesThroughNetwork();
  }, [connected, answering, machines.version]);
  // A Pal's conversations show under the Pal, not in the Home thread feed (#248).
  const palThreads = usePalThreadIds();
  const { sections, total } = useMemo(
    () =>
      activitySections({
        threads: lists.threads.filter((t) => !palThreads.has(t.id)),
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
    [lists, list, spaceId, machine, machines.machines, app.omitted, palThreads],
  );
  const ordered = useMemo(
    () =>
      homeActivityOrder(sections, filter),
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
  const reset = useCallback((offset = 0) => {
    scrolled.current = false;
    setHeld(null);
    setActivityDockCollapsed(false);
    anchor.current = offset;
    setBrowsing(offset > 0);
    feed.current?.scrollToOffset({ offset, animated: false });
  }, []);
  // Changing a section keeps the cards in view. Home returns to the greeting.
  useEffect(() => reset(), [app.activeId, machine, spaceId, reset]);
  function selectFilter(key: Filter) {
    setFilter(key);
    reset(landing);
  }
  useFocusEffect(useCallback(() => subscribeActivityHome(reset), [reset]));
  function onScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    scroll.onScroll(event);
    const { nativeEvent } = event;
    const y = Math.max(
      0,
      Math.min(
        nativeEvent.contentOffset.y,
        nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height,
      ),
    );
    if (landing && browsing !== (y >= landing * 0.7)) setBrowsing(y >= landing * 0.7);
    if (y > landing + 20) scrolled.current = true;
    if (y <= landing + 2 && held) setHeld(null);
    if (y > landing + 8 && !held) setHeld({ scope, ids: ordered.map((e) => e.thread.id) });
    if (y <= 4 || Math.abs(y - anchor.current) > 24) {
      setActivityDockCollapsed(y > landing + 40 && y > anchor.current);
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
  // The socket can retry indefinitely after the machine has gone offline.
  const waiting = app.status === "connecting" || (reachable && !answering);
  const welcome = !app.activeId;
  const empty = welcome || total === 0 || (minima && !live);
  useEffect(() => {
    if (empty) {
      setFilter("all");
      reset();
    }
  }, [empty, reset]);
  const filters: Filter[] = ["all", "pinned", "active", "working", "settled"];
  if (!filters.includes(filter)) filters.unshift(filter);
  return (
    <View style={{ flex: 1, backgroundColor: colors.page, paddingTop: insets.top }}>

      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 10 }}>
        {regular && live && !sidebarOpen
          ? <IconButton name="sidebar.left" label="Show sidebar" onPress={toggleSidebar} />
          : <Brand size={36} />}
        {app.activeId && (
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <MachineTitle disconnected={minima && !live ? (waiting ? "reconnecting" : "closed") : undefined} />
          </View>
        )}
        <View style={{ flex: 1 }} />
        {!empty && <MenuButton
          label="Activity sections and reply settings"
          items={[
            {
              title: "Activity",
              inline: true,
              children: ACTIVITY_SECTIONS.map((s) => ({
                title: labels[s] + "  " + sections[s].count,
                icon: sectionIcons[s],
                checked: s === filter,
                onPress: () => selectFilter(s),
              })),
            },
            ...(!switchable ? spaceItems : []),
            {
              title: "Reply suggestions",
              icon: "sparkles",
              children: [
                {
                  title: "Model and style", icon: "cpu",
                  onPress: () => router.push({ pathname: "/settings-detail", params: { category: "replies" } }),
                },
                {
                  title: "Suggest replies", icon: "sparkles",
                  checked: prefs.enabled,
                  onPress: () => prefs.setEnabled(!prefs.enabled),
                },
                {
                  title: "Learn my style on this device", icon: "pencil",
                  checked: prefs.personalization,
                  onPress: () => prefs.setPersonalization(!prefs.personalization),
                },
                {
                  title: "Reset learned style", icon: "trash",
                  disabled: !prefs.profileSamples,
                  onPress: prefs.resetProfile,
                },
              ],
            },
            { title: "Mentions and requests", icon: "envelope.open", onPress: () => router.push("/activity") },
          ]}
        >
          <View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Icon name="slider.horizontal.3" size={21} color={colors.ink} />
          </View>
        </MenuButton>}
        {switchable && live ? (
          <MenuButton label="Switch workspace or open settings" items={[
            ...spaceItems,
            { title: "Settings", icon: "gearshape", onPress: () => router.push("/settings") },
          ]}>
            <View style={{ flexDirection: "row", gap: 4, height: 44, alignItems: "center", maxWidth: 134 }}>
              <T numberOfLines={1} variant="footnote" style={{ flexShrink: 1, fontWeight: "600" }}>
                {spaces.spaces.find(space => space.id === spaceId)?.name ?? "Workspaces"}
              </T>
              <Icon name="chevron.down" size={13} color={colors.secondary} />
            </View>
          </MenuButton>
        ) : <IconButton name="gearshape" label="Settings" onPress={() => router.push("/settings")} />}
      </View>
      {minima && !live ? (
        <MinimaConnection
          paired={!welcome}
          reconnecting={waiting}
          bottom={insets.bottom + (regular ? space.md : COMPOSER_BOTTOM)}
          onConnect={() => router.navigate(welcome ? "/connect" : "/machines")}
        />
      ) : empty && !minima ? (
        <View style={{ flex: 1, paddingBottom: insets.bottom + COMPOSER_BOTTOM }}>
          <PullRefresh offset={scroll.offset} enabled={answering} refreshing={refreshing}
            onRefresh={() => void load(true)} label="Refreshing threads">
            <ScrollView
              onScroll={scroll.onScroll} scrollEventThrottle={16}
              contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 18 }}
            >
              <PalMessage mood={welcome ? "welcome" : live ? "empty" : "offline"} />
              {reconnecting && <T tone="secondary" style={{ textAlign: "center", marginTop: 12 }}>Reconnecting…</T>}
              {!!error && <T tone="negative" style={{ textAlign: "center" }}>{error}</T>}
            </ScrollView>
          </PullRefresh>
          {live ? <View style={{ height: COMPOSER_HEIGHT }} /> : (
            <View style={{ paddingHorizontal: 18 }}>
              <Button capsule role="prominent" onPress={() => router.navigate(welcome ? "/connect" : "/machines")}>
                {welcome ? "Connect your computer" : "Open machines"}
              </Button>
            </View>
          )}
        </View>
      ) : (
        <>
          {(reconnecting || !reachable) && (
            <Tap
              label="Open connections"
              onPress={() => router.push(app.activeId ? "/machines" : "/connect")}
              style={{ minHeight: 44, justifyContent: "center" }}
            >
              <T tone="accent" style={{ textAlign: "center" }}>
                {reconnecting ? "Reconnecting…" : "Offline · Open connections"}
              </T>
            </Tap>
          )}
          <BlurTargetView ref={feedTarget} style={{ flex: 1 }} onLayout={minima ? e => setHeight(e.nativeEvent.layout.height) : undefined}>
            {(!minima || height > 0) && (
              <PullRefresh offset={scroll.offset} enabled={answering} refreshing={refreshing}
                onRefresh={() => void load(true)} label="Refreshing threads" top={minima ? 16 : 58}>
                <FlatList
                  snapToOffsets={minima ? [0, landing] : undefined}
                  snapToEnd={!minima}
                  decelerationRate="normal"
                  ListHeaderComponent={minima ? (
                    <MinimaHome
                      height={landing}
                      clearance={insets.bottom + (regular ? space.md : COMPOSER_BOTTOM) + COMPOSER_HEIGHT}
                      onShowThreads={() => feed.current?.scrollToOffset({ offset: landing, animated: !reduced })}
                    />
                  ) : null}
                  automaticallyAdjustKeyboardInsets
                  ref={feed}
                  viewabilityConfig={viewability}
                  onViewableItemsChanged={onVisible}
                  data={data}
                  keyExtractor={(e) => e.thread.id}
                  initialNumToRender={4}
                  windowSize={5}
                  contentContainerStyle={{ padding: 14, paddingTop: minima ? 0 : 56, gap: 12,
                    minHeight: minima ? landing * 2 : undefined,
                    paddingBottom: insets.bottom + COMPOSER_BOTTOM + COMPOSER_HEIGHT + space.xl }}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode="on-drag"
                  onScroll={onScroll}
                  scrollEventThrottle={32}
                  onEndReached={() => {
                    if (scrolled.current && !error) void load(false);
                  }}
                  onEndReachedThreshold={0.6}
                  renderItem={({ item, index }) => {
                    const home = all.machineOfThread(item.thread.id);
                    return (
                      <>
                        <FeedCard
                          onOpen={openThread}
                          thread={item.thread}
                          visible={cloud && foreground && visible.has(item.thread.id)}
                          sectionLabel={labels[item.section]}
                          project={all.projectLabelOf(item.thread)}
                          summary={summaries.get(item.thread.id)}
                          machineName={home?.name}
                          offline={home?.offline}
                        />
                        {!minima && index === 1 && data.length > 2 && (
                          <T variant="caption" tone="secondary" style={{ textAlign: "center", marginTop: space.md }}>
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
              </PullRefresh>
            )}
            {!empty && (!minima || browsing) && <Animated.View entering={minima && !reduced ? FadeIn.duration(120) : undefined} pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, top: 0 }}>
              <LinearGradient
                pointerEvents="none"
                colors={[colors.background, colors.background + "FA", colors.background + "00"]}
                locations={[0, 0.63, 1]}
                style={{ position: "absolute", left: 0, right: 0, height: 56 }}
              />
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ flexGrow: 1 }}>
                <View style={{ flexGrow: 1, minWidth: 32 + filters.length * 96 }}>
                  <ActivityPills
                    options={filters.map(key => ({
                      value: key,
                      label: labels[key],
                      count: key === "all" ? undefined : sections[key].count,
                    }))}
                    value={filter}
                    onChange={selectFilter}
                  />
                </View>
              </ScrollView>
            </Animated.View>}
          </BlurTargetView>
        </>
      )}
      <GlassTarget.Provider value={empty && !minima ? undefined : feedTarget}>
        {live && <FeedComposer empty={empty} />}
      </GlassTarget.Provider>
    </View>
  );
}

export default function Home() {
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (router.canGoBack()) return false;
      confirm({ title: "Exit Koko?", confirm: "Exit", destructive: true, onConfirm: () => BackHandler.exitApp() });
      return true;
    });
    return () => subscription.remove();
  }, []));
  const { regular } = useLayout();
  const app = useApp();
  const live = useMachineAccess();
  const { homeStyle } = useTheme();
  if (!app.ready) return null;
  if (homeStyle === "minima") return <Feed key="minima" live={live} minima />;
  // Split Home embeds the composer directly, bypassing the stack gate.
  if (regular && live) return <NewThread />;
  return <Feed live={live} />;
}
