// The thread's persistent goal on the phone (#114): one quiet line under the
// header while a goal exists, carrying the goal text itself. Tapping it is
// the one control that opens the editor; with no goal there is no line, and
// "Set goal…" in the thread menu is the entry point. The goal folds live
// from the shared client state, so a change on another client lands here.
import { router } from "expo-router";
import { View } from "react-native";
import { THREAD_GOAL_FEATURE } from "../state/protocol";
import type { ThreadState } from "../state/transcript";
import { threadSupports, useThreadValue } from "../state/runtime";
import { goalBarLabel, goalBarText } from "../state/threadGoalModel";
import { Icon, T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";

const selectGoal = (state: ThreadState) => state.goal ?? null;

export function openThreadGoal(threadId: string) {
  router.push({ pathname: "/thread-goal", params: { threadId } });
}

/** Whether this thread's machine has persistent goals; an older daemon hides the line and the menu item. */
export function goalSupported(threadId: string): boolean {
  return threadSupports(threadId, THREAD_GOAL_FEATURE);
}

export function ThreadGoalBar({ threadId }: { threadId: string }) {
  const { colors } = useTheme();
  const goal = useThreadValue(threadId, selectGoal);
  if (!goal || !goalSupported(threadId)) return null;
  return (
    <View style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}>
      <Tap
        label={goalBarLabel(goal)}
        feedback="highlight"
        hitSlop={{ top: 4, bottom: 4 }}
        onPress={() => openThreadGoal(threadId)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 36,
          paddingHorizontal: space.md,
          paddingVertical: space.xs,
          borderRadius: 999,
          backgroundColor: colors.surface,
        }}
      >
        <Icon name="target" size={16} color={goal.paused ? colors.muted : colors.secondary} />
        <T
          variant="footnote"
          tone={goal.paused ? "muted" : "secondary"}
          numberOfLines={1}
          style={{ flex: 1 }}
        >
          {goalBarText(goal)}
        </T>
      </Tap>
    </View>
  );
}
