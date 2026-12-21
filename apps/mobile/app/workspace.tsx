import { isChildThread } from "../../../packages/koko-client/src/subagents";
import { autoCompactMark, canCompactThread } from "../../../packages/koko-client/src/compaction";
import { useSettings } from "../src/state/settings";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { confirm } from "../src/ui/Alert";
import { InsetGroup, ListRow, SectionHeader } from "../src/ui/List";
import { showToast } from "../src/ui/Toast";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { TaskRow } from "../src/features/Tasks";
import { Changes } from "../src/features/Changes";
import { Files } from "../src/features/Files";
import { Terminal } from "../src/features/Terminal";
import { Artifacts } from "../src/features/Artifacts";
import { ThreadNotes } from "../src/features/ThreadNotes";
import { archiveThread, snoozeThread, togglePinThread, unarchiveThread, wakeThread } from "../src/features/threadActions";
import { archiveConfirmMessage } from "../src/state/archiveConfirm";
import { restoredSortTime } from "../src/state/restoredPlace";
import { isSnoozed, SNOOZE_PRESETS, snoozePresetLabel, wakeLabel } from "../../../packages/koko-client/src/snooze";
import { type Checkpoint, type RuntimeTask } from "../src/state/protocol";
import {
  errorText,
  loadThread,
  refresh,
  rpc,
  threadMachine,
  useApp,
  useThread,
  useThreadLive,
} from "../src/state/runtime";
import { useLists } from "../src/state/useLists";
import { Button, Empty, ErrorBanner, Field, Page } from "../src/ui/primitives";
import { CONTENT_MAX_WIDTH, space, useTheme } from "../src/ui/theme";

export default function Workspace() {
  const {
    threadId,
    projectId,
    terminalId,
    login,
    tab: initialTab,
    reveal,
    diffTurnId,
    diffPath,
  } = useLocalSearchParams<{
    threadId?: string;
    projectId?: string;
    terminalId?: string;
    login?: string;
    tab?: string;
    /** A folder Files opens expanded (the outside-change row's repository). */
    reveal?: string;
    /** A chat file link's Open diff: that turn's changes, landed on this file. */
    diffTurnId?: string;
    diffPath?: string;
  }>();
  const app = useApp();
  const snapshot = useThread(threadId ?? "");
  const { settings } = useSettings();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const thread = app.threads.find((t) => t.id === threadId) ?? snapshot.thread;
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  // A named project id is a listed one; a thread's own id resolves to its logical project.
  const project = projectId
    ? lists.projects.find((p) => p.id === projectId)
    : thread
      ? lists.projectOf(thread)
      : undefined;
  // Checkpoints, renames and workspace actions go to the thread's own machine (#245).
  const live = useThreadLive(threadId);
  const tab = initialTab ?? (threadId ? "More" : "Files");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const tasks = snapshot.tasks;
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [title, setTitle] = useState(thread?.title ?? "");
  useEffect(() => {
    if (!threadId || !live) return;
    let alive = true;
    void Promise.all([rpc("threads.checkpoints", { thread_id: threadId })])
      .then(([c]) => {
        if (alive) {
          setCheckpoints(c.checkpoints);
        }
      })
      .catch((e) => {
        if (alive) setError(errorText(e, "load this workspace"));
      });
    return () => {
      alive = false;
    };
  }, [threadId, tab, live]);
  async function run(work: () => Promise<unknown>, done?: string) {
    setBusy(true);
    setError("");
    try {
      await work();
      if (done) showToast(done);
      await refresh(threadMachine(threadId));
      if (threadId) await loadThread(threadId);
    } catch (e) {
      setError(errorText(e, "refresh this workspace"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <KeyboardAvoidingView
      behavior="padding"
      automaticOffset
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      <Stack.Screen
        options={{
          title: tab === "More" ? "Thread details" : tab,
          headerStyle: { backgroundColor: tab === "Changes" || tab === "Artifacts" || tab === "More" ? colors.grouped : colors.background },
        }}
      />
      {tab === "Changes" && threadId ? (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          style={{ flex: 1, backgroundColor: colors.grouped }}
          contentContainerStyle={{ paddingTop: space.sm, paddingBottom: insets.bottom + space["2xl"], width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center" }}
          keyboardShouldPersistTaps="handled"
        >
          <Changes threadId={threadId} turnId={diffTurnId} initialPath={diffPath} />
        </ScrollView>
      ) : tab === "Terminal" && threadId ? (
        <View style={{ flex: 1 }}>
          <Terminal key={`${app.activeId}:${threadId}:${terminalId ?? ""}`} threadId={threadId} initialTerminalId={terminalId} connectorLogin={login === "1"} />
        </View>
      ) : tab === "Files" && project ? (
        <Files key={project.id} project={project} threadId={threadId} reveal={reveal} />
      ) : (
        <Page grouped={tab === "Artifacts" || tab === "More"}>
          <ErrorBanner error={error} />
          {tab === "Artifacts" && thread && <Artifacts key={`${app.activeId}:${threadId}`} thread={thread} />}
          {tab === "Notes" && threadId && <ThreadNotes key={`${app.activeId}:${threadId}`} threadId={threadId} />}
          {tab === "More" && thread && (
            <>
              <SectionHeader title="Title" first />
              <View style={{ gap: space.md }}>
                <Field label="Thread title" hideLabel value={title} onChangeText={setTitle} placeholder="Name this thread" />
                <View style={{ alignSelf: "flex-start" }}>
                  <Button
                    size="medium"
                    busy={busy}
                    disabled={!title.trim() || title === thread.title}
                    onPress={() => void run(() => rpc("threads.update", { thread_id: thread.id, title: title.trim() }), "Thread renamed")}
                  >
                    Rename
                  </Button>
                </View>
              </View>
              <SectionHeader title="Conversation" />
              <InsetGroup>
                <ListRow
                  title={thread.pinned ? "Unpin thread" : "Pin thread"}
                  leading={thread.pinned ? "pin.slash" : "pin"}
                  onPress={() => void run(() => togglePinThread(thread))}
                />
                {thread.status !== "archived" && isSnoozed(thread) ? (
                  <ListRow
                    title={`Wake thread (snoozed ${wakeLabel(thread)})`}
                    leading="bell.fill"
                    onPress={() => void run(() => wakeThread(thread))}
                  />
                ) : null}
                {thread.status !== "archived"
                  ? SNOOZE_PRESETS.map((preset) => (
                      <ListRow
                        key={preset.id}
                        title={`Snooze ${snoozePresetLabel(preset).replace(/^./, (c) => c.toLowerCase())}`}
                        leading="moon"
                        onPress={() => void run(() => snoozeThread(thread, preset.choice(new Date())))}
                      />
                    ))
                  : null}
                <ListRow
                  title="Agent, model and permissions"
                  leading="slider.horizontal.3"
                  chevron
                  onPress={() => router.push({ pathname: "/configure", params: { threadId: thread.id } })}
                />
                <ListRow
                  title="Hand off to another agent"
                  leading="arrow.left.arrow.right"
                  chevron
                  onPress={() => router.push({ pathname: "/configure", params: { threadId: thread.id, handoff: "1" } })}
                />
                <ListRow
                  title="Skills, plugins and commands"
                  leading="sparkles"
                  chevron
                  onPress={() => router.push({ pathname: "/capabilities", params: { threadId: thread.id } })}
                />
                {canCompactThread(thread.provider.kind, !!thread.provider_session_id, snapshot.providerCommands ?? []) ? (
                  <ListRow
                    title="Compact conversation"
                    subtitle="The agent summarizes its context to make room"
                    leading="arrow.down.right.and.arrow.up.left"
                    onPress={() => void run(() => rpc("threads.compact", { thread_id: thread.id }), "Compacting the conversation")}
                  />
                ) : null}
                <ListRow
                  title="Release agent session"
                  subtitle="Frees resources; your next message resumes it"
                  leading="stop.circle"
                  onPress={() => void run(() => rpc("threads.release", { thread_id: thread.id }), "Session released")}
                />
                {thread.status === "archived" ? (
                  // Delegated and subagent children stay archived with their parent.
                  isChildThread(thread) ? null : (
                    <ListRow
                      title="Unarchive thread"
                      leading="tray.and.arrow.up"
                      onPress={() =>
                        void (async () => {
                          // The shared action patches the listed row at once and toasts a refusal itself (#711).
                          if (await unarchiveThread(thread.id)) {
                            showToast("Thread unarchived");
                            await loadThread(thread.id);
                          }
                        })()
                      }
                    />
                  )
                ) : (
                  <ListRow
                    title="Archive thread"
                    leading="archivebox"
                    onPress={() =>
                      void (async () => {
                        // Finished children archive with it (#457): name how many.
                        const preview = await rpc("threads.archive_preview", { thread_id: thread.id }).catch(() => null);
                        const children = preview?.archived_child_thread_ids?.length ?? 0;
                        confirm({
                          title: "Archive this thread?",
                          message: archiveConfirmMessage(thread.title, children),
                          confirm: "Archive",
                          destructive: false,
                          onConfirm: () =>
                            void run(async () => {
                              // The shared action patches the listed row at once and shows the Undo toast (#711).
                              // A stale refusal keeps this screen: the thread
                              // was not archived and has activity to see.
                              if (await archiveThread(thread.id, restoredSortTime(thread), thread.last_seq))
                                router.dismissTo("/library");
                            }),
                        });
                      })()
                    }
                  />
                )}
              </InsetGroup>
              <SectionHeader title="Agent limits" />
              <InsetGroup>
                {snapshot.providerUsage?.context ? (
                  <ListRow
                    title="Context used"
                    subtitle={`${snapshot.providerUsage.context.used_tokens.toLocaleString()} of ${snapshot.providerUsage.context.window_tokens.toLocaleString()} tokens${(() => { const mark = snapshot.thread ? autoCompactMark(settings?.compaction?.auto_compact_tokens?.[snapshot.thread.provider.kind], snapshot.providerUsage.context.window_tokens) : null; return mark ? ` · ${mark.label}` : ""; })()}`}
                  />
                ) : snapshot.contextMeter ? (
                  <ListRow title="Context used" subtitle={snapshot.contextMeter === "unknown" ? "Unknown after compaction. It updates on the next reply." : "Cleared. It updates on the next reply."} />
                ) : null}
                {snapshot.providerUsage?.limits?.map((limit) => (
                  <ListRow
                    key={limit.name}
                    title={limit.name}
                    subtitle={limit.resets_at ? `Resets ${new Date(limit.resets_at * 1000).toLocaleString()}` : limit.resets_text ? `Resets ${limit.resets_text}` : undefined}
                    meta={`${Math.round(limit.used_percent)}% used`}
                  />
                ))}
                {!snapshot.providerUsage?.context && !snapshot.providerUsage?.limits?.length && (
                  <Empty variant="inline" title="This agent has not reported its limits." />
                )}
              </InsetGroup>
              <SectionHeader title="Agent activity" count={tasks.length || undefined} />
              <InsetGroup>
                {tasks.length ? (
                  tasks.map((task) => (
                    <View key={task.id} style={{ paddingHorizontal: space.lg }}>
                      <TaskRow task={task} />
                    </View>
                  ))
                ) : (
                  <Empty variant="inline" title="No background agents or processes." />
                )}
              </InsetGroup>
              <SectionHeader title="Checkpoints" count={checkpoints.length || undefined} />
              <InsetGroup>
                {checkpoints.length ? (
                  checkpoints.map((checkpoint, i) => (
                    <ListRow
                      key={checkpoint.turn_id}
                      title={`Checkpoint ${i + 1}`}
                      subtitle={new Date(checkpoint.created_at).toLocaleString()}
                      leading="clock.arrow.circlepath"
                      onPress={() =>
                        confirm({
                          title: `Restore checkpoint ${i + 1}?`,
                          message: "Workspace files and the conversation return to this point.",
                          confirm: "Restore",
                          onConfirm: () =>
                            void run(
                              () => rpc("threads.revert", { thread_id: thread.id, turn_id: checkpoint.turn_id }),
                              "Checkpoint restored",
                            ),
                        })
                      }
                    />
                  ))
                ) : (
                  <Empty variant="inline" title="Checkpoints appear after completed turns." />
                )}
              </InsetGroup>
            </>
          )}
        </Page>
      )}
    </KeyboardAvoidingView>
  );
}
