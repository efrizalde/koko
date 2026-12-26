// Queued messages for a running thread, opened from the bottom bar's "N queued" capsule.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { ScrollView } from "react-native";
import { QueuedPrompts } from "../src/features/QueuedPrompts";
import { usePalForThread } from "../src/state/pals";
import { supportsPalJoin, useApp } from "../src/state/runtime";
import { SectionFooter } from "../src/ui/List";
import { space, useTheme } from "../src/ui/theme";

export default function QueuedSheet() {
  const { threadId = "" } = useLocalSearchParams<{ threadId: string }>();
  const { colors } = useTheme();
  const app = useApp();
  const items = app.queue.filter((item) => item.thread_id === threadId);
  const hold = app.queueHolds.find((h) => h.thread_id === threadId) ?? null;
  // A Pal's rows say for themselves why they wait; most join the running turn at once.
  const pal = usePalForThread(threadId);
  const joins = !!pal && supportsPalJoin(threadId);
  // The queue drained (the turn picked them up): nothing left to show.
  useEffect(() => {
    if (!items.length && router.canGoBack()) router.back();
  }, [items.length]);
  return (
    <>
      <Stack.Screen options={{ headerStyle: { backgroundColor: colors.grouped } }} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, backgroundColor: colors.page }}
        contentContainerStyle={{ padding: space.lg, paddingBottom: space["3xl"] }}
      >
        <QueuedPrompts items={items} hold={hold} />
        {!hold && !joins && <SectionFooter inset>These send in order when the current turn ends.</SectionFooter>}
      </ScrollView>
    </>
  );
}
