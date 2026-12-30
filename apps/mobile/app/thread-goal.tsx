// The one editor for a thread's persistent goal (#114), opened from the goal
// line under the header and from "Set goal…" in the thread menu. Saving
// never sends a message: the goal reaches the agent on the next turn, every
// turn, until paused or cleared here. The revision guard refuses a stale
// editor instead of overwriting another client's change.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { MAX_THREAD_GOAL_CHARS, type ThreadGoal } from "../src/state/protocol";
import { errorText, rpc, useThreadValue } from "../src/state/runtime";
import { goalDraftState, goalTokenEstimateLabel } from "../src/state/threadGoalModel";
import type { ThreadState } from "../src/state/transcript";
import { HeaderActions } from "../src/ui/ActionMenu";
import { haptics } from "../src/ui/haptics";
import { Button, ErrorBanner, Field, T } from "../src/ui/primitives";
import { space, useTheme } from "../src/ui/theme";

const selectGoal = (state: ThreadState) => state.goal ?? null;
const selectLoaded = (state: ThreadState) => state.loaded;

export default function ThreadGoalSheet() {
  const { threadId = "" } = useLocalSearchParams<{ threadId: string }>();
  const { colors } = useTheme();
  // Seed from the folded thread state so the editor opens with the current
  // text; a thread that is not loaded yet answers through the fetch below.
  const folded = useThreadValue(threadId, selectGoal);
  const loaded = useThreadValue(threadId, selectLoaded);
  const [goal, setGoal] = useState<ThreadGoal | null | undefined>(loaded ? folded : undefined);
  const [draft, setDraft] = useState(loaded ? (folded?.text ?? "") : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    if (!loaded) {
      rpc("threads.goal.get", { thread_id: threadId })
        .then((current) => {
          if (!alive.current) return;
          setGoal(current);
          setDraft(current?.text ?? "");
        })
        .catch((e) => {
          if (alive.current) setError(errorText(e, "load the goal"));
        });
    }
    return () => {
      alive.current = false;
    };
    // The sheet is keyed per opening; the seed is read once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { chars, over, dirty, canSave } = goalDraftState(goal ?? null, draft);
  const ready = goal !== undefined && canSave && !busy;

  const run = async (action: () => Promise<unknown>, verb: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      haptics.success();
      if (alive.current) router.back();
    } catch (e) {
      if (!alive.current) return;
      setError(errorText(e, verb));
      setBusy(false);
    }
  };
  const save = (paused?: boolean) =>
    run(
      () =>
        rpc("threads.goal.set", {
          thread_id: threadId,
          text: draft.trim(),
          ...(paused === undefined ? {} : { paused }),
          expected_revision: goal?.revision ?? 0,
        }),
      "save the goal",
    );

  return (
    <>
      <Stack.Screen
        options={{
          title: goal ? "Thread goal" : "Set a goal",
          headerStyle: { backgroundColor: colors.grouped },
        }}
      />
      {Platform.OS === "ios" && (
        <HeaderActions
          buttons={[{ title: "Save goal", prominent: true, disabled: !ready, onPress: () => void save() }]}
        />
      )}
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.grouped }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, gap: space.lg }}
      >
        <T variant="footnote" tone="secondary">
          {goal?.paused
            ? "Paused: stored, but not sent to the agent until you resume it."
            : "Sent to the agent with every turn until you pause or clear it. Saving sends nothing now."}
        </T>
        <Field
          label="Thread goal"
          placeholder="What this thread exists to achieve…"
          value={draft}
          onChangeText={(value) => {
            setDraft(value);
            setError("");
          }}
          autoFocus
          multiline
          editable={goal !== undefined && !busy}
          error={over ? `${chars} of ${MAX_THREAD_GOAL_CHARS} characters. Shorten it to save.` : undefined}
          style={{ minHeight: 120, textAlignVertical: "top" }}
        />
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm }}>
          <T variant="footnote" tone="muted">
            {chars && !over ? goalTokenEstimateLabel(chars) : ""}
          </T>
          <T variant="footnote" tone="muted">
            {chars ? `${chars} / ${MAX_THREAD_GOAL_CHARS}` : ""}
          </T>
        </View>
        <ErrorBanner error={error} />
        {Platform.OS !== "ios" && (
          <Button role="prominent" busy={busy} disabled={!ready} onPress={() => void save()}>
            Save goal
          </Button>
        )}
        {goal && !dirty && (
          <Button role="tinted" disabled={busy} onPress={() => void save(!goal.paused)}>
            {goal.paused ? "Resume goal" : "Pause goal"}
          </Button>
        )}
        {goal && (
          <Button
            role="destructive"
            disabled={busy}
            onPress={() =>
              void run(
                () => rpc("threads.goal.clear", { thread_id: threadId, expected_revision: goal.revision }),
                "clear the goal",
              )
            }
          >
            Clear goal
          </Button>
        )}
      </ScrollView>
    </>
  );
}
