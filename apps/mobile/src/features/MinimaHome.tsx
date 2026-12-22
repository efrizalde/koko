import { useRef, useState, type ReactElement } from "react";
import { FlatList, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { Thread } from "../state/protocol";
import { Icon, T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";
import { HomePal } from "./HomePal";
import { SpaceSwitcher } from "./Spaces";

export function MinimaHome({ threads, renderThread }: {
  threads: Thread[];
  renderThread: (thread: Thread) => ReactElement;
}) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const list = useRef<FlatList<Thread>>(null);
  const [height, setHeight] = useState(0);
  const jump = (offset: number) => list.current?.scrollToOffset({ offset, animated: !reduced });
  return (
    <View style={{ flex: 1 }} onLayout={e => setHeight(e.nativeEvent.layout.height)}>
      {height > 0 && (
        <FlatList
          ref={list}
          data={threads}
          keyExtractor={thread => thread.id}
          renderItem={({ item }) => renderThread(item)}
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
  );
}
