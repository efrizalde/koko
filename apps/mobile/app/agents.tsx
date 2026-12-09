// The Agents sheet (ux-thread H2/H9): opened from the thread's bottom-bar capsule or a
// transcript's "N processes running" row. Held messages wait at the top of Agents. `/tasks` shows the same list full screen.
//
// The sheet reads only what it shows: the thread's tasks and record, never the whole
// snapshot, so a streaming reply under it (a publish every 32 ms) does not redraw it.
// The child list comes from the cache the thread screen filled, so it opens populated.
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { AgentsList, useAgents, type AgentsSegment } from "../src/features/AgentsSheet";
import type { AgentRow } from "../src/state/agents";
import { useListedThread, useThreadValue } from "../src/state/runtime";
import type { ThreadState } from "../src/state/transcript";
import { space, useTheme } from "../src/ui/theme";

const tasksOf = (snapshot: ThreadState) => snapshot.tasks;
const threadOf = (snapshot: ThreadState) => snapshot.thread;
const CONTENT = { padding: space.lg, paddingBottom: space["3xl"] };
const close = () => router.back();

export default function AgentsSheet() {
  const { threadId = "", segment: requested } = useLocalSearchParams<{ threadId: string; segment?: string }>();
  const { colors } = useTheme();
  const listed = useListedThread(threadId);
  const loaded = useThreadValue(threadId, threadOf);
  const tasks = useThreadValue(threadId, tasksOf);
  const thread = listed ?? loaded;
  const model = useAgents(thread, tasks, { live: true });
  const [chosen, setSegment] = useState<AgentsSegment | null>(
    requested === "processes" || requested === "agents" ? requested : null,
  );
  // Until a segment is asked for or tapped, follow the data: agents if any, else processes.
  const segment = chosen ?? (model.agents.length || !model.processes.length ? "agents" : "processes");
  const open = useCallback(
    (row: AgentRow) => {
      // Close the sheet first so the destination is pushed on the stack, not under it.
      close();
      if ("thread" in row.target) router.push({ pathname: "/thread/[id]", params: { id: row.target.thread } });
      else router.push({ pathname: "/tasks", params: { threadId, taskId: row.target.task } });
    },
    [threadId],
  );
  return (
    <>
      <Stack.Screen options={{ headerStyle: { backgroundColor: colors.grouped } }} />
      <AgentsList
        threadId={threadId}
        model={model}
        segment={segment}
        onSegment={setSegment}
        beforeOpen={close}
        onOpen={open}
        contentInsetAdjustmentBehavior="automatic"
        style={{ backgroundColor: colors.grouped }}
        contentContainerStyle={CONTENT}
      />
    </>
  );
}
