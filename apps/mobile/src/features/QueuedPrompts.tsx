// Follow-ups queued behind a running turn. The bottom bar shows one capsule ("2 queued");
// the list, with edit, reorder and remove, lives in the Queued messages sheet (ux-thread S2: no
// lists expanding inside the floating chrome).
import { palQueueNote, runningTurnId } from "../../../../packages/koko-client/src/steering";
import { pendingSends } from "../state/pendingSends";
import { canSteerQueued, steerQueued } from "../state/steerQueued";
import { randomUUID } from "expo-crypto";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { promptText, replacePromptText } from "../../../../packages/koko-client/src/prompts";
import { queuedPreview, queuedRowTitle } from "../../../../packages/koko-client/src/composerTray";
import type { QueueEditReceipt } from "../../../../packages/koko-client/src/queueEditLock";
import { isQueueMoveRefusal, queueMoveAnchor, type QueueMoveDirection } from "../../../../packages/koko-client/src/queueMove";
import { canCancelQueued, canMergeQueued, isQueueMergeRefusal, mergeConfirmation, previousQueuedId } from "../../../../packages/koko-client/src/queueMerge";
import { confirm } from "../ui/Alert";
import type { QueueHold, QueuedMessage } from "../state/protocol";
import { usePalForThread } from "../state/pals";
import { useComposerProviders } from "../state/machineProviders";
import { queueHoldNotice, queuedSummary } from "../../../../packages/koko-client/src/queueHold";
import { orchestrationLabel } from "../state/orchestration";
import { releaseQueueEdit } from "../state/queueEditLock";
import { errorText, refreshQueue, rpc, supportsQueueEditLock, supportsPalJoin, supportsQueuePause, useThreadLive, useThreadValue, useListedThread, listedThread, threadConnection } from "../state/runtime";
import { showToast } from "../ui/Toast";
import { InsetGroup, ListRow } from "../ui/List";
import { Button, Field, Icon, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";

/** "2 queued ›" on the bottom bar: opens the Queued messages sheet. */
export function QueuedCapsule({ threadId, count, paused = false, pausedCount = 0 }: { threadId: string; count: number; paused?: boolean; pausedCount?: number }) {
  const { colors } = useTheme();
  const summary = queuedSummary(count, pausedCount, paused);
  return (
    <Tap
      label={`${summary}. Open queue`}
      onPress={() => router.push({ pathname: "/queued", params: { threadId } })}
      hitSlop={{ top: 4, bottom: 4 }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        height: 36,
        minHeight: 36,
        paddingStart: space.md,
        paddingEnd: space.sm,
        borderRadius: radius.full,
        backgroundColor: colors.raised,
      }}
    >
      <T variant="label" style={{ fontVariant: ["tabular-nums"] }}>
        {summary}
      </T>
      <Icon name="chevron.right" size={12} color={colors.muted} />
    </Tap>
  );
}

/** The queue as inset rows, numbered in send order: tap to edit a prompt, long-press to move or remove it. */
export function QueuedPrompts({ items, hold = null }: { items: QueuedMessage[]; hold?: QueueHold | null }) {
  // The editor opens only on a confirmed edit lock, so the message cannot
  // send half-edited; leaving the editor releases it, and a release that
  // hits a dropped connection is resent unlock-only on reconnect.
  const [editing, setEditing] = useState<QueueEditReceipt | null>(null);
  const editingRef = useRef<QueueEditReceipt | null>(null);
  editingRef.current = editing;
  const editingItem = items.find((item) => item.id === editing?.id);
  // Leaving the sheet mid-edit leaves the editor: release the lock.
  useEffect(
    () => () => {
      if (editingRef.current) void releaseQueueEdit(editingRef.current);
    },
    [],
  );
  const starting = useRef(false);
  const threadId = items[0]?.thread_id ?? "";
  const thread = useListedThread(threadId);
  const live = useThreadLive(threadId);
  const turn = useThreadValue(threadId, snapshot => runningTurnId(snapshot.blocks, thread?.status));
  const [steering, setSteering] = useState<string | null>(null);
  // A Pal chat's messages join the running turn on their own: no Steer, and a line only when one has to wait.
  const pal = usePalForThread(threadId);
  const joins = !!pal && supportsPalJoin(threadId);
  const providers = useComposerProviders(thread);
  const version = providers.find((item) => item.kind === thread?.provider.kind)?.version;
  const note = joins && thread && !hold ? palQueueNote(pal.profile.name, thread, version) : null;

  async function steer(item: QueuedMessage) {
    if (!turn || starting.current || hold || editingRef.current || !threadConnection(threadId).open ||
        !canSteerQueued(listedThread(threadId), item)) return;
    starting.current = true;
    setSteering(item.id);
    try {
      const id = randomUUID();
      const outcome = await steerQueued(rpc, item, turn, id, error => {
        pendingSends.add({
          id, threadId, message: item.message, at: new Date().toISOString(), delivery: "steer",
          state: "failed", error: errorText(error, "steer this message"),
        });
      });
      showToast(outcome === "sent" ? "Sent to the running turn" : outcome === "queued"
        ? "Turn ended. Message queued again." : "Delivery unconfirmed. Check the thread before retrying.");
    } catch (error) {
      showToast(errorText(error, "take this message out of the queue"));
    } finally {
      refreshQueue(threadId);
      starting.current = false;
      setSteering(null);
    }
  }

  async function startEdit(item: QueuedMessage) {
    if (editing?.id === item.id || starting.current) return;
    starting.current = true;
    if (editing) void releaseQueueEdit(editing);
    setEditing(null);
    const session_id = randomUUID();
    // An older daemon has no edit lock: the editor still opens, unlocked,
    // exactly as before; the empty version marks no lock to release.
    if (!supportsQueueEditLock(item.thread_id)) {
      setEditing({ thread_id: item.thread_id, id: item.id, session_id, queue_version: "" });
      starting.current = false;
      return;
    }
    try {
      const { queue_version } = await rpc("queue.edit_lock", { thread_id: item.thread_id, id: item.id, session_id });
      setEditing({ thread_id: item.thread_id, id: item.id, session_id, queue_version });
    } catch (e) {
      refreshQueue(item.thread_id);
      showToast(errorText(e, "edit the queued message"));
    } finally {
      starting.current = false;
    }
  }
  function closeEditor() {
    if (editing) void releaseQueueEdit(editing);
    setEditing(null);
  }
  const [resuming, setResuming] = useState(false);
  async function resume() {
    if (!hold || resuming) return;
    setResuming(true);
    try {
      await rpc("queue.resume", { thread_id: hold.thread_id, turn_id: hold.turn_id });
      refreshQueue(hold.thread_id);
    } catch (e) {
      refreshQueue(hold.thread_id);
      showToast(errorText(e, "resume the queued messages"));
    } finally {
      setResuming(false);
    }
  }
  return (
    <View style={{ gap: space.lg }}>
      {hold && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <T variant="footnote" tone="muted" style={{ flex: 1 }}>
            {queueHoldNotice(hold.reason)}
          </T>
          <Button role="tinted" size="medium" busy={resuming} disabled={resuming} onPress={() => void resume()}>
            Resume
          </Button>
        </View>
      )}
      <InsetGroup>
        {items.map((item, index) => {
          const relayed = orchestrationLabel(item.message);
          // Same preview as the desktop tray: the words, then the labels of the mentions
          // the prompt carries, so the row names its model, skill or file. The subtitle
          // stays for pause state, so the labels ride in the three-line title, with long
          // words capped so the labels land inside the clip.
          const preview = queuedPreview(item.message);
          const text = relayed ?? queuedRowTitle(preview);
          const steerable = !joins && live && turn && !hold && !editing && !relayed && canSteerQueued(thread, item);
          const canUp = queueMoveAnchor(items, item.id, "up") !== null;
          const canDown = queueMoveAnchor(items, item.id, "down") !== null;
          const previousId = previousQueuedId(items, item.id);
          // A merge never folds under an edit of either row; removal stays
          // available even then, and cancelling clears the edit lock.
          const canMerge = canMergeQueued(items, item.id) && editing?.id !== item.id && editing?.id !== previousId;
          return (
            <ListRow
              key={item.id}
              title={text}
              titleLines={3}
              trailing={steerable ? (
                <Button size="small" capsule busy={steering === item.id} disabled={!!steering}
                  onPress={() => void steer(item)}>Steer now</Button>
              ) : undefined}
              leading={<T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>{index + 1}</T>}
              subtitle={item.paused ? "Paused" : item.blocked_reason ?? (relayed ? "Agent message" : note ?? undefined)}
              subtitleLines={!item.paused && item.blocked_reason ? 3 : undefined}
              onPress={relayed ? undefined : () => void startEdit(item)}
              swipe={{ trailing: [{ title: "Remove", icon: "minus.circle", tone: "negative", full: true, onPress: () => void remove(item, () => { if (editing?.id === item.id) setEditing(null); }) }] }}
              menu={[
                ...(steerable ? [{ title: "Steer now", disabled: !!steering, onPress: () => void steer(item) }] : []),
                ...(relayed ? [] : [{ title: "Edit", icon: "pencil" as const, onPress: () => void startEdit(item) }]),
                ...(supportsQueuePause(item.thread_id)
                  ? [{ title: item.paused ? "Resume" : "Pause", icon: item.paused ? "play.circle" as const : "pause.circle" as const, onPress: () => void setPaused(item) }]
                  : []),
                ...(previousId ? [{ title: "Merge with previous", icon: "arrow.triangle.merge" as const, disabled: !canMerge, onPress: () => merge(items, item) }] : []),
                { title: "Move up", icon: "arrow.up.circle.fill" as const, disabled: !canUp, onPress: () => void move(items, item, "up") },
                { title: "Move down", icon: "arrow.down.circle.fill" as const, disabled: !canDown, onPress: () => void move(items, item, "down") },
                { title: "Remove from queue", icon: "minus.circle" as const, destructive: true, disabled: !canCancelQueued({ editLocked: editing?.id === item.id }), onPress: () => void remove(item, () => { if (editing?.id === item.id) setEditing(null); }) },
              ]}
            />
          );
        })}
      </InsetGroup>
      {editingItem && editing && <QueuedEditor key={editing.session_id} item={editingItem} receipt={editing} onDone={closeEditor} />}
    </View>
  );
}

/** Pause or resume one follow-up: later ones keep sending around a paused row. */
async function setPaused(item: QueuedMessage) {
  try {
    await rpc("queue.set_paused", { thread_id: item.thread_id, id: item.id, paused: !item.paused });
    refreshQueue(item.thread_id);
  } catch (e) {
    refreshQueue(item.thread_id);
    showToast(errorText(e, item.paused ? "resume the queued message" : "pause the queued message"));
  }
}

/** One position per move, past the neighbor crossed. A refusal re-reads the queue and says why. */
async function move(items: QueuedMessage[], item: QueuedMessage, direction: QueueMoveDirection) {
  const anchorId = queueMoveAnchor(items, item.id, direction);
  if (!anchorId) return;
  try {
    await rpc("queue.move", { thread_id: item.thread_id, id: item.id, anchor_id: anchorId });
  } catch (e) {
    if (isQueueMoveRefusal(e)) refreshQueue(item.thread_id);
    showToast(errorText(e, "move the queued message"));
  }
}

async function remove(item: QueuedMessage, clearEdit?: () => void) {
  try {
    await rpc("queue.remove", { thread_id: item.thread_id, id: item.id });
    // Cancelling clears the message and any edit lock on it, so later
    // queued messages proceed in order.
    clearEdit?.();
    showToast("Removed from the queue");
  } catch (e) {
    showToast(errorText(e, "remove the queued message"));
  }
}

/** Fold a follow-up into the one before it, keeping that row's place. When
 * an attachment would change paragraph, the order it will send in is
 * confirmed first (`queueMerge.ts`); a refusal re-reads the queue. */
function merge(items: QueuedMessage[], item: QueuedMessage) {
  const intoId = previousQueuedId(items, item.id);
  if (!intoId) return;
  const run = async () => {
    try {
      await rpc("queue.merge", { thread_id: item.thread_id, id: item.id, into_id: intoId });
      showToast("Merged into the previous message");
    } catch (e) {
      if (isQueueMergeRefusal(e)) refreshQueue(item.thread_id);
      showToast(errorText(e, "merge the queued messages"));
    }
  };
  const confirmation = mergeConfirmation(items, item.id);
  if (!confirmation) return void run();
  confirm({
    title: "Merge these follow-ups?",
    message: `Editing the merged message would move an attachment to another paragraph. It will send in this order:\n\n${confirmation.order.map((line, index) => `${index + 1}. ${line}`).join("\n")}`,
    confirm: "Merge",
    destructive: false,
    onConfirm: () => void run(),
  });
}

function QueuedEditor({ item, receipt, onDone }: { item: QueuedMessage; receipt: QueueEditReceipt; onDone: () => void }) {
  const live = useThreadLive(item.thread_id);
  const [text, setText] = useState(promptText(item.message));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attached = item.message.parts.some((part) => part.type !== "text");
  // Renew the lock while the editor stays open, so a long edit never
  // lapses into dispatch; a failed renewal retries on the next beat.
  useEffect(() => {
    if (!receipt.queue_version) return;
    const beat = setInterval(() => {
      void rpc("queue.edit_lock", { thread_id: receipt.thread_id, id: receipt.id, session_id: receipt.session_id }).catch(() => {});
    }, 120_000);
    return () => clearInterval(beat);
  }, [receipt]);
  async function save() {
    setBusy(true);
    setError("");
    try {
      await rpc("queue.update", { ...item, message: replacePromptText(item.message, text) });
      onDone();
    } catch (e) {
      setError(errorText(e, "save the queued message"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: space.md }}>
      <Field label="Edit queued message" multiline autoFocus value={text} onChangeText={setText} editable={!busy} error={error} />
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.lg, alignItems: "center" }}>
        <Button role="plain" size="medium" disabled={busy} onPress={onDone}>
          Cancel
        </Button>
        <Button
          role="tinted"
          size="medium"
          busy={busy}
          disabled={!live || (!text.trim() && !attached)}
          onPress={() => void save()}
        >
          Save
        </Button>
      </View>
    </View>
  );
}
