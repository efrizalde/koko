import { useCallback, useMemo, useRef, useState } from "react";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { subscribeActivityHome } from "../state/activityDock";
import { beginFreeChat } from "../state/draft";
import { useLayout } from "../state/layout";
import { attentionSignals, useListState } from "../state/listState";
import { progressOfLists, useLiveProgressVersion } from "../state/liveProgress";
import { restoredSortTime } from "../state/restoredPlace";
import { threadHasActivity, warmPressedThread } from "../state/runtime";
import { currentSpaceId, useSpaces } from "../state/spaces";
import { bucketWord, DEFAULT_FILTER, filterThreads, relativeTime, threadBucket } from "../state/threadList";
import { useLists } from "../state/useLists";
import { Brand } from "../ui/Brand";
import { allowEntry } from "../ui/ConnectionGate";
import { COMPOSER_BOTTOM } from "../ui/dockLayout";
import { ListRow } from "../ui/List";
import { MachineTitle } from "./MachineFilter";
import { FlatList, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { Thread } from "../state/protocol";
import { Button, Icon, IconButton, T, Tap } from "../ui/primitives";
import { CONTENT_MAX_WIDTH, space, useTheme } from "../ui/theme";
import { HomePal } from "./HomePal";
import { SpaceSwitcher } from "./Spaces";

export function MinimaHome() {
  const lists = useLists();
  const spaceId = currentSpaceId(useSpaces());
  const signals = attentionSignals(useListState());
  const version = useLiveProgressVersion();
  const isWorking = useCallback((thread: Thread) => threadHasActivity(thread, lists.activity), [lists.activity]);
  const threads = useMemo(() => filterThreads({
    threads: lists.threads, projects: lists.projects, spaceId, filter: DEFAULT_FILTER,
    isWorking, progressOf: progressOfLists(lists),
  }), [lists, spaceId, isWorking, version]);
  const { regular, sidebarOpen, toggleSidebar } = useLayout();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const list = useRef<FlatList<Thread>>(null);
  const [height, setHeight] = useState(0);
  const jump = (offset: number) => list.current?.scrollToOffset({ offset, animated: !reduced });
  useFocusEffect(useCallback(() => subscribeActivityHome(() => {
    list.current?.scrollToOffset({ offset: 0, animated: !reduced });
  }), [reduced]));
  return (
    <View style={{ flex: 1, backgroundColor: colors.page, paddingTop: insets.top, paddingBottom: insets.bottom + (regular ? space.md : COMPOSER_BOTTOM) }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md }}>
        {regular && !sidebarOpen
          ? <IconButton name="sidebar.left" label="Show sidebar" onPress={toggleSidebar} />
          : <Brand size={36} />}
        <View style={{ minWidth: 0, flexShrink: 1 }}><MachineTitle /></View>
        <View style={{ flex: 1 }} />
        <IconButton name="gearshape" label="Settings" onPress={() => router.push("/settings")} />
      </View>
      <View style={{ flex: 1 }} onLayout={e => setHeight(e.nativeEvent.layout.height)}>
        {height > 0 && (
          <FlatList
            ref={list}
            data={threads}
            keyExtractor={thread => thread.id}
            renderItem={({ item }) => (
              <ListRow
                title={item.title || "Untitled thread"}
                subtitle={lists.projectLabelOf(item)}
                meta={bucketWord(threadBucket(item, signals, isWorking)) ?? relativeTime(restoredSortTime(item))}
                dimmed={lists.machineOfThread(item.id)?.offline}
                onPress={() => {
                  if (!allowEntry("thread/[id]")) return;
                  router.push({ pathname: "/thread/[id]", params: { id: item.id } });
                  requestAnimationFrame(() => warmPressedThread(item.id));
                }}
              />
            )}
            showsVerticalScrollIndicator={false}
            // Only the landing screen pages. Beyond the second stop the list scrolls freely.
            snapToOffsets={[0, height]}
            snapToEnd={false}
            decelerationRate="fast"
            contentContainerStyle={{ minHeight: height * 2, paddingBottom: space.lg }}
            ListHeaderComponent={
              <>
                <View style={{ height, alignItems: "center" }}>
                  <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, paddingHorizontal: space.lg }}>
                    {height > 240 && <HomePal size={Math.min(112, height * 0.2)} />}
                    <T variant="title" accessibilityRole="header" style={{ textAlign: "center" }}>What’s on your mind?</T>
                  </View>
                  <Tap label="Show threads" onPress={() => jump(height)}
                    style={{ minHeight: 52, alignItems: "center", gap: 4, justifyContent: "center" }}>
                    <T variant="subhead" tone="secondary">Threads</T>
                    <Icon name="chevron.down" color={colors.secondary} size={14} />
                  </Tap>
                </View>
                <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                    <T variant="title" accessibilityRole="header">Threads</T>
                    <Tap label="Back to top" onPress={() => jump(0)} style={{ minHeight: 44, justifyContent: "center" }}>
                      <T variant="subhead" tone="accent">Back to top</T>
                    </Tap>
                  </View>
                  <View style={{ alignSelf: "flex-start" }}><SpaceSwitcher compact always /></View>
                </View>
              </>
            }
            ListEmptyComponent={<T variant="body" tone="secondary" style={{ padding: space.lg }}>No threads in this space yet.</T>}
          />
        )}
      </View>
      <View style={{ alignSelf: "center", width: "100%", maxWidth: CONTENT_MAX_WIDTH, paddingHorizontal: space.lg, paddingTop: space.sm }}>
        <Button capsule role="prominent" icon="square.and.pencil" onPress={() => {
          if (!allowEntry("new-thread")) return;
          beginFreeChat();
          router.push({ pathname: "/new-thread", params: { fromFeed: "1", minima: "1" } });
        }}>New thread</Button>
      </View>
    </View>
  );
}
