// "Edited 3 files +42 −7" under a finished turn that changed files: the files with their counts, a
// tap opens one, and the newest turn offers Undo (rewind the workspace and conversation to before it).
import { router } from "expo-router";
import { memo, useCallback, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import type { ContentPart, Diff, FileChange } from "../state/protocol";
import { isGeneratedFile, orderFilesGeneratedLast } from "../../../../packages/koko-client/src/generatedFiles";
import { folderSharedWithRunningThread, rewindOutcomeText } from "../../../../packages/koko-client/src/rewind.ts";
import { discardedTurnIds, rewoundTurnIds } from "../../../../packages/koko-client/src/transcript.ts";
import { count } from "../state/format";
import { restoreEditedMessage } from "../state/pendingSends";
import { errorText, getState, loadThread, rpc, useThreadValue } from "../state/runtime";
import type { ThreadState } from "../state/transcript";
import { Alert, confirm } from "../ui/Alert";
import { FileIcon } from "../ui/FileIcon";
import { Button, Icon, T, Tap } from "../ui/primitives";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";

const diffs = new Map<string, Diff | null>();
const VISIBLE = 5;

const STATUS: Record<string, { letter: string; tone: "positive" | "negative" | "warning" | "secondary" }> = {
  added: { letter: "A", tone: "positive" },
  deleted: { letter: "D", tone: "negative" },
  renamed: { letter: "R", tone: "secondary" },
  modified: { letter: "M", tone: "warning" },
};

/** The newest turn of an idle thread can be undone; older ones rewind from the answer's menu. */
function useCanUndo(threadId: string, turnId: string) {
  const select = useCallback(
    (snapshot: ThreadState) =>
      snapshot.blocks.at(-1)?.turnId === turnId &&
      snapshot.thread?.status !== "running" &&
      snapshot.thread?.status !== "awaiting-approval",
    [turnId],
  );
  return useThreadValue(threadId, select);
}

export async function rewindTurn(threadId: string, turnId: string, restoreFiles = true) {
  try {
    const result = await rpc("threads.revert", { thread_id: threadId, turn_id: turnId, restore_files: restoreFiles });
    for (const key of [...diffs.keys()]) if (key.startsWith(`${threadId}:`)) diffs.delete(key);
    await loadThread(threadId);
    showToast(rewindOutcomeText(result.files_restored ?? restoreFiles, result.conversation ?? "forked"));
    return result;
  } catch (e) {
    showToast(errorText(e, "rewind the thread"));
    return null;
  }
}

export function confirmRewind(threadId: string, turnId: string, undo = false) {
  confirm({
    title: undo ? "Undo this turn?" : "Rewind to before this turn?",
    message:
      "The conversation goes back to before this message, and files return to how they were then, including undoing your later edits. Later turns leave the conversation.",
    confirm: undo ? "Undo turn" : "Rewind",
    onConfirm: () => void rewindTurn(threadId, turnId),
  });
}

/**
 * Edit from here (#252): rewind to before an earlier message, then hand the
 * message back to the composer. Keeping the file changes is the safe choice;
 * Revert restores the workspace too and says so.
 */
export function confirmEditFromHere(threadId: string, turnId: string, parts: ContentPart[]) {
  const state = getState();
  const thread = state.threads.find((th) => th.id === threadId);
  if (thread && (thread.status === "running" || thread.status === "awaiting-approval")) {
    showToast("This thread is still working. Edit when the reply finishes.");
    return;
  }
  const sharedFolder = !!thread && folderSharedWithRunningThread(state.threads, thread);
  const edit = async (restoreFiles: boolean) => {
    const result = await rewindTurn(threadId, turnId, restoreFiles);
    if (result) restoreEditedMessage(threadId, result.message ?? { parts });
  };
  Alert.alert(
    "Edit from here",
    "The conversation goes back to before this message, and the message returns to the composer for editing. Turns after it leave the conversation. Keep changes rewinds the conversation only; Revert also restores files to before this message, undoing later edits including yours." +
      (sharedFolder ? " Another thread is working in this folder right now, so files can't be restored." : ""),
    [
      { text: "Cancel", style: "cancel" },
      { text: "Keep changes", onPress: () => void edit(false) },
      ...(sharedFolder ? [] : [{ text: "Revert", style: "destructive" as const, onPress: () => void edit(true) }]),
    ],
  );
}

/** Regenerate the last reply (#252): the daemon sends exactly one new turn. */
export async function regenerateReply(threadId: string) {
  try {
    await rpc("threads.regenerate", { thread_id: threadId });
  } catch (e) {
    showToast(errorText(e, "regenerate the reply"));
  }
}

export const EditedFilesCard = memo(function EditedFilesCard({ threadId, turnId }: { threadId: string; turnId: string }) {
  const { colors } = useTheme();
  const key = `${threadId}:${turnId}`;
  const [diff, setDiff] = useState<Diff | null | undefined>(() => diffs.get(key));
  const [openChoice, setOpenChoice] = useState<boolean | null>(null);
  const [all, setAll] = useState(false);
  // A reverted turn's edits no longer exist in the workspace: the card says so itself, starts collapsed, and
  // its rows no longer open the live file view.
  const discarded = useThreadValue(threadId, useCallback((snapshot: ThreadState) => discardedTurnIds(snapshot.blocks).has(turnId), [turnId]));
  // A rewound turn's changes were kept or restored by the rewind's own choice; Undo must not second-guess it.
  const rewound = useThreadValue(threadId, useCallback((snapshot: ThreadState) => rewoundTurnIds(snapshot.blocks).has(turnId), [turnId]));
  const open = openChoice ?? !discarded;
  const canUndo = useCanUndo(threadId, turnId) && !discarded && !rewound;
  useEffect(() => {
    if (diffs.has(key)) return setDiff(diffs.get(key));
    let alive = true;
    rpc("threads.diff", { thread_id: threadId, turn_id: turnId, include_patch: false })
      .then((result) => {
        diffs.set(key, result);
        if (diffs.size > 200) diffs.delete(diffs.keys().next().value!);
        if (alive) setDiff(result);
      })
      .catch(() => {
        // No git, or the checkpoint is gone: no card.
        diffs.set(key, null);
        if (alive) setDiff(null);
      });
    return () => {
      alive = false;
    };
  }, [key, threadId, turnId]);
  if (!diff || !diff.files.length) return null;
  const adds = diff.files.reduce((n, file) => n + file.additions, 0);
  const dels = diff.files.reduce((n, file) => n + file.deletions, 0);
  // Hand-written files first, generated files last, so the visible head is the reviewable change.
  const ordered = orderFilesGeneratedLast(diff.files);
  const files = all ? ordered : ordered.slice(0, VISIBLE);
  const openFile = (file: FileChange) => {
    const projectId = getState().threads.find((thread) => thread.id === threadId)?.project_id;
    router.push({ pathname: "/file", params: { threadId, projectId, path: file.path, scope: "thread" } });
  };
  return (
    <View
      style={{
        borderRadius: radius.md,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
        backgroundColor: colors.card,
        overflow: "hidden",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingStart: space.md, paddingEnd: space.xs, minHeight: 44 }}>
        <Tap
          label={`${open ? "Hide" : "Show"} ${discarded ? "discarded" : "edited"} files. ${count(diff.files.length, "file")} edited, ${adds} lines added, ${dels} removed${discarded ? ". These changes were reverted and are not in the workspace" : ""}`}
          expanded={open}
          onPress={() => setOpenChoice(!open)}
          style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: space.sm }}
        >
          <T variant="subhead" tone={discarded ? "muted" : undefined} style={{ fontWeight: "500" }} numberOfLines={1}>
            {`Edited ${count(diff.files.length, "file")}`}
          </T>
          {discarded ? (
            <T variant="footnote" tone="muted" style={{ fontWeight: "600" }}>Discarded</T>
          ) : (
            <>
              <T variant="footnote" tone="positive" style={{ fontVariant: ["tabular-nums"] }}>{`+${adds}`}</T>
              <T variant="footnote" tone="negative" style={{ fontVariant: ["tabular-nums"] }}>{`−${dels}`}</T>
            </>
          )}
          <Icon name={open ? "chevron.up" : "chevron.down"} size={12} color={colors.muted} />
        </Tap>
        {canUndo && (
          <Button size="medium" role="plain" icon="arrow.uturn.backward" onPress={() => confirmRewind(threadId, turnId, true)}>
            Undo
          </Button>
        )}
      </View>
      {discarded && (
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>
          <T variant="footnote" tone="muted">Reverted, these changes are not in the workspace</T>
        </View>
      )}
      {open && (
        <Animated.View entering={FadeIn.duration(160)}>
          {files.map((file) => {
            const status = STATUS[file.status] ?? STATUS.modified!;
            const slash = file.path.lastIndexOf("/");
            return (
              <Tap
                key={file.path}
                label={discarded ? `${file.path}, ${file.status}, discarded` : `Open ${file.path}, ${file.status}`}
                feedback={discarded ? undefined : "highlight"}
                disabled={discarded}
                onPress={() => openFile(file)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, minHeight: 40, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line, opacity: discarded ? 0.6 : 1 }}
              >
                <T variant="code" tone={status.tone} style={{ width: 14, fontWeight: "600" }}>
                  {status.letter}
                </T>
                <FileIcon path={file.path} size={16} color={colors.muted} />
                <T variant="code" numberOfLines={1} style={{ flexShrink: 0, maxWidth: "60%" }} ellipsizeMode="middle">
                  {file.path.slice(slash + 1)}
                </T>
                <T variant="code" tone="muted" numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1 }}>
                  {slash > 0 ? file.path.slice(0, slash) : ""}
                </T>
                {isGeneratedFile(file) && (
                  <T variant="footnote" tone="muted">
                    generated
                  </T>
                )}
                {!file.binary && (
                  <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                    {`+${file.additions} −${file.deletions}`}
                  </T>
                )}
              </Tap>
            );
          })}
          {diff.files.length > VISIBLE && (
            <Tap
              label={all ? "Show fewer files" : `Show ${count(diff.files.length - VISIBLE, "more file")}`}
              onPress={() => setAll(!all)}
              feedback="highlight"
              style={{ paddingHorizontal: space.md, minHeight: 40, justifyContent: "center", borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}
            >
              <T variant="footnote" tone="accent">
                {all ? "Show fewer" : `Show ${count(diff.files.length - VISIBLE, "more file")}`}
              </T>
            </Tap>
          )}
        </Animated.View>
      )}
    </View>
  );
});
