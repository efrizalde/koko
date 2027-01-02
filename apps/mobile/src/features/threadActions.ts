import { router } from "expo-router";
import { useMemo } from "react";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { ownerClient } from "../state/machineRequests";
import { moveBanner } from "../../../../packages/koko-client/src/continueOn";
import { isSubagentThread } from "../../../../packages/koko-client/src/subagents";
import { machineParity } from "../state/machineActions";
import { machineHub, useMachineView } from "../state/runtime";
import { offersMachineMoves, threadMachineModel } from "../state/threadMachineModel";
import type { Thread } from "../state/protocol";
import { forgetRestoredPlace, rememberRestoredPlace, restoredSortTime } from "../state/restoredPlace";
import { optimisticThreadWrite } from "../state/optimisticThread";
import { errorText, listedThread, mutate, noteArchiveReceipt, refresh, rpc } from "../state/runtime";
import { noteUnseenActivity } from "../state/listState";
import { isArchiveNewActivity } from "../../../../packages/koko-client/src/problems";
import { Alert } from "../ui/Alert";
import { failedToast } from "../ui/failedToast";
import { runUndo } from "./undoAttempt";
import type { MenuItem } from "../ui/menuModel";
import { showToast } from "../ui/Toast";
import * as Clipboard from "expo-clipboard";
import { threadCopyReference } from "../../../../packages/koko-client/src/threadReferences";
import { isSnoozed, parseCustomSnooze, SNOOZE_PRESETS, snoozePatch, snoozePresetLabel, snoozeRestorePatch, wakeLabel, WAKE_PATCH, type SnoozeChoice } from "../../../../packages/koko-client/src/snooze";

/** The snooze a thread had, kept so an Undo can put it back. */
type PriorSnooze = Pick<Thread, "snoozed_until" | "snoozed_indefinitely">;
const priorSnoozeOf = (thread: PriorSnooze): PriorSnooze => ({ snoozed_until: thread.snoozed_until, snoozed_indefinitely: thread.snoozed_indefinitely });

/**
 * Archive a thread, then "Thread archived · Undo" for five seconds. The
 * archive names `seenLastSeq`, the `last_seq` of the row it was swiped or
 * tapped from (the listed row when the caller names none), so activity that
 * landed after that row was drawn refuses it instead of being buried
 * unseen (#1085); the same sequence travels with a replayed action. A
 * refusal is handled here, once: the optimistic row returns, the list
 * refreshes, the thread reads unread, and one short notice says why.
 * Returns false for that refusal; other failures reject as before. An
 * older daemon ignores the sequence and archives as it always has.
 */
export async function archiveThread(threadId: string, updatedAt?: string, seenLastSeq?: number): Promise<boolean> {
  const listed = listedThread(threadId);
  const seen = seenLastSeq ?? listed?.last_seq;
  // Archiving ends a snooze; the Undo toast puts it back (exact prior state).
  const priorSnooze = listed ? priorSnoozeOf(listed) : undefined;
  let result;
  try {
    // The row leaves the live lists at once; a refused archive puts it back (#711).
    result = await optimisticThreadWrite(listed, { status: "archived" }, () =>
      mutate("threads.archive", { thread_id: threadId, ...(seen !== undefined ? { seen_last_seq: seen } : {}) }, undefined, (receipt) => {
        // Confirmed: out of the startup cache now (#909), children included,
        // and their saved transcript copies leave this phone at once.
        const childIds = receipt?.archived_child_thread_ids ?? [];
        const owner = machineHub().machineOfThread(threadId);
        void noteArchiveReceipt(threadId, childIds, owner);
      }),
    );
  } catch (e) {
    if (!isArchiveNewActivity(e)) throw e;
    noteUnseenActivity(threadId);
    await refresh(machineHub().machineOfThread(threadId)).catch(() => {});
    showToast("Not archived: this thread has new activity");
    return false;
  }
  showArchivedToast(threadId, updatedAt, result?.archived_child_thread_ids?.length ?? 0, priorSnooze);
  return true;
}

/** "Thread archived · Undo": Undo brings the thread (and children archived with it, #457) back to its exact prior place and snooze. */
export function showArchivedToast(threadId: string, updatedAt?: string, archivedChildren = 0, priorSnooze?: PriorSnooze) {
  const label = archivedChildren ? `Thread archived with ${archivedChildren} child thread${archivedChildren === 1 ? "" : "s"}` : "Thread archived";
  showToast(label, { title: "Undo", icon: "arrow.uturn.backward", onPress: () => void unarchiveThread(threadId, updatedAt, priorSnooze) }, 5000);
}

/**
 * Bring an archived thread back as idle. With `updatedAt` (the archive Undo)
 * it keeps its prior place, and with `priorSnooze` its prior snooze goes
 * back on. An explicit unarchive passes neither and comes back awake on top.
 */
export async function unarchiveThread(threadId: string, updatedAt?: string, priorSnooze?: PriorSnooze): Promise<boolean> {
  // Undo keeps the thread's prior place on this phone too (#710), for a
  // computer that restamps it anyway; an explicit unarchive goes to the top.
  if (updatedAt) rememberRestoredPlace(threadId, updatedAt);
  else forgetRestoredPlace(threadId);
  try {
    // The row reads idle at once; a refused unarchive restores it (#711).
    await optimisticThreadWrite(listedThread(threadId), { status: "idle" }, () =>
      mutate(
        "threads.unarchive",
        { thread_id: threadId, ...(updatedAt ? { restore_updated_at: updatedAt } : {}) },
        undefined,
        // Confirmed: back in the startup cache now (#909).
        (thread) => machineHub().confirmRestore(thread),
      ),
    );
  } catch (e) {
    forgetRestoredPlace(threadId);
    failedToast(e, "unarchive the thread", { params: { thread_id: threadId }, retry: () => void unarchiveThread(threadId, updatedAt, priorSnooze) });
    return false;
  }
  const restore = priorSnooze ? snoozeRestorePatch(priorSnooze) : null;
  if (restore) {
    try {
      await mutate("threads.update", { thread_id: threadId, ...restore });
    } catch (e) {
      // The thread is back; only its snooze is missing, and the retry restores it.
      failedToast(e, "restore the snooze", { params: { thread_id: threadId }, retry: () => void unarchiveThread(threadId, updatedAt, priorSnooze) });
      return false;
    }
  }
  return true;
}

/**
 * Export a thread as a ZIP (#289): the daemon builds the archive on the
 * thread's own machine, the phone downloads it to its cache, and the share
 * sheet hands it wherever the user chooses. Nothing is sent anywhere else.
 */
export async function exportThread(thread: Thread) {
  showToast("Preparing export…");
  try {
    const built = await rpc("threads.export", { thread_id: thread.id });
    const client = ownerClient({ threadId: thread.id });
    if (!client) throw Error("The machine that owns this thread is offline.");
    const response = await client.fetch(`/exports/${built.export_id}`);
    if (!response.ok) throw Error(response.status === 404 ? "The export expired. Try again." : `The export could not be fetched (${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const dir = new Directory(Paths.cache, "koko-export");
    dir.create({ idempotent: true, intermediates: true });
    const file = new File(dir, built.file_name);
    if (!file.exists) file.create();
    file.writeSync(bytes);
    await Sharing.shareAsync(file.uri, { mimeType: "application/zip", dialogTitle: "Export thread" });
  } catch (e) {
    failedToast(e, "export the thread", { params: { thread_id: thread.id }, retry: () => void exportThread(thread) });
  }
}

/** Run a toast Undo write; a failure says so with Retry instead of vanishing. */
function undoWrite(thread: Thread, action: string, run: () => Promise<unknown>) {
  runUndo(run, (e, retry) => failedToast(e, action, { params: { thread_id: thread.id }, retry }));
}

/** Pin or unpin, the row showing it at once and rolling back on a refusal (#711). Rejects when the write failed. */
export async function pinThread(thread: Thread, pinned: boolean) {
  await optimisticThreadWrite(listedThread(thread.id), { pinned }, () =>
    mutate("threads.update", { thread_id: thread.id, pinned }),
  );
}

/** Pin or unpin with a five-second Undo toast (#47). */
export async function togglePinThread(thread: Thread) {
  const pinned = !thread.pinned;
  await pinThread(thread, pinned);
  showToast(pinned ? "Thread pinned" : "Thread unpinned", {
    title: "Undo", icon: "arrow.uturn.backward",
    onPress: () => undoWrite(thread, pinned ? "unpin the thread" : "pin the thread", () => pinThread(thread, !pinned)),
  }, 5000);
}

/** Snooze with a five-second Undo toast restoring the prior snooze state. */
export async function snoozeThread(thread: Thread, choice: SnoozeChoice) {
  const prior = priorSnoozeOf(thread);
  await mutate("threads.update", { thread_id: thread.id, ...snoozePatch(choice) });
  const label = "indefinitely" in choice ? "Snoozed indefinitely" : `Snoozed ${wakeLabel({ snoozed_until: choice.until.toISOString() })}`;
  showToast(label, {
    title: "Undo", icon: "arrow.uturn.backward",
    onPress: () => undoWrite(thread, "undo the snooze", () => mutate("threads.update", { thread_id: thread.id, ...(snoozeRestorePatch(prior) ?? WAKE_PATCH) })),
  }, 5000);
}

/** Wake a snoozed thread now, with Undo back to its prior snooze. */
export async function wakeThread(thread: Thread) {
  const prior = priorSnoozeOf(thread);
  await mutate("threads.update", { thread_id: thread.id, ...WAKE_PATCH });
  showToast("Thread woken", {
    title: "Undo", icon: "arrow.uturn.backward",
    onPress: () => {
      const restore = snoozeRestorePatch(prior);
      if (restore) undoWrite(thread, "put the snooze back", () => mutate("threads.update", { thread_id: thread.id, ...restore }));
    },
  }, 5000);
}

/**
 * Ask for a custom snooze time, the mobile counterpart of the desktop
 * dialog's custom field. An unreadable value shows an error and snoozes
 * nothing; it never silently reuses the last duration.
 */
export function promptCustomSnooze(thread: Thread, refresh: () => unknown, fail: (e: unknown) => void) {
  Alert.prompt(
    "Snooze custom time",
    "Try “45m”, “2 hours”, “tomorrow 9am”, or a date and time.",
    [
      { text: "Cancel", style: "cancel" },
      {
        text: "Snooze",
        onPress: (value) => {
          const choice = parseCustomSnooze(value ?? "");
          if (!choice) {
            Alert.alert("That time could not be read", "Try “45m”, “2 hours”, “tomorrow 9am”, or a date and time.");
            return;
          }
          void snoozeThread(thread, choice).then(refresh).catch(fail);
        },
      },
    ],
    "plain-text",
  );
}

/** Settle with a five-second Undo toast (#47); Undo reopens and restores the pin settling cleared. */
export async function settleThread(thread: Thread) {
  const updated = await mutate("threads.update", { thread_id: thread.id, settle: true, ...(thread.pinned ? { pinned: false } : {}) });
  // A computer too old to record a settle answers without it; say so instead of pretending.
  if (!updated.older_at) throw Error("Update Koko on that computer to settle threads from your phone.");
  showToast("Thread settled", {
    title: "Undo", icon: "arrow.uturn.backward",
    onPress: () => undoWrite(thread, "reopen the thread", () => mutate("threads.update", { thread_id: thread.id, move_out_of_older: true, ...(thread.pinned ? { pinned: true } : {}) })),
  }, 5000);
}

/** Reopen a settled thread, with Undo back to settled. */
export async function reopenThread(thread: Thread) {
  await mutate("threads.update", { thread_id: thread.id, move_out_of_older: true });
  showToast("Thread reopened", {
    title: "Undo", icon: "arrow.uturn.backward",
    onPress: () => undoWrite(thread, "settle the thread", () => mutate("threads.update", { thread_id: thread.id, settle: true })),
  }, 5000);
}

/**
 * The Snooze / Wake menu items: presets, indefinite, and a custom time.
 * `wake: false` leaves Wake out where another control already owns it
 * (the snooze strip's Return now).
 */
export function snoozeMenuItems(thread: Thread, refresh: () => unknown, fail: (e: unknown) => void, options: { wake?: boolean } = {}): MenuItem[] {
  const items: MenuItem[] = [];
  if (options.wake !== false && isSnoozed(thread))
    items.push({ title: `Wake (snoozed ${wakeLabel(thread)})`, icon: "bell", onPress: () => void wakeThread(thread).then(refresh).catch(fail) });
  for (const preset of SNOOZE_PRESETS)
    items.push({
      title: `Snooze ${snoozePresetLabel(preset).replace(/^./, (c) => c.toLowerCase())}`,
      icon: "moon",
      onPress: () => void snoozeThread(thread, preset.choice(new Date())).then(refresh).catch(fail),
    });
  items.push({ title: "Snooze custom time…", icon: "moon", onPress: () => promptCustomSnooze(thread, refresh, fail) });
  return items;
}

/** The actions behind a thread row's long-press (Threads list, iPad sidebar). */
export function threadMenuItems(
  thread: Thread,
  options: {
    refresh: () => unknown;
    onError?: (message: string) => void;
    /** The computer groups settled threads (a 0.25 daemon), so settling and "Never auto-settle" mean something. */
    older?: boolean;
  },
): MenuItem[] {
  const fail = (e: unknown) => options.onError?.(errorText(e, "change the thread"));
  const update = (patch: { pinned?: boolean; keep_out_of_older?: boolean; settle?: boolean; move_out_of_older?: boolean; snoozed_until?: string | null; snooze_indefinitely?: boolean }) => {
    void rpc("threads.update", { thread_id: thread.id, ...patch })
      .then(options.refresh)
      .catch(fail);
  };
  const archived = thread.status === "archived";
  const items: MenuItem[] = [
    {
      title: thread.pinned ? "Unpin thread" : "Pin thread",
      icon: thread.pinned ? "pin.slash" : "pin",
      onPress: () => void togglePinThread(thread).then(options.refresh).catch(fail),
    },
  ];
  if (!archived) items.push(...snoozeMenuItems(thread, options.refresh, fail));
  if (!archived && thread.older_at)
    items.push({ title: "Reopen thread", icon: "tray.and.arrow.up", onPress: () => void reopenThread(thread).then(options.refresh).catch(fail) });
  else if (
    !archived &&
    options.older &&
    !thread.coordinator_project_id &&
    thread.status !== "running" &&
    thread.status !== "awaiting-approval"
  )
    items.push({
      title: "Settle thread",
      icon: "moon.zzz",
      onPress: () => void settleThread(thread).then(options.refresh).catch(fail),
    });
  if (!archived && thread.keep_out_of_older)
    items.push({ title: "Allow auto-settling", icon: "clock.badge.checkmark", onPress: () => update({ keep_out_of_older: false }) });
  else if (!archived && options.older && !thread.pinned && !thread.coordinator_project_id)
    items.push({ title: "Never auto-settle", icon: "clock.badge.xmark", onPress: () => update({ keep_out_of_older: true }) });
  if (!archived)
    items.push({
      title: "Tags…",
      icon: "tag",
      onPress: () =>
        router.push({ pathname: "/thread-tags", params: { threadId: thread.id, tags: (thread.tags ?? []).join(", ") } }),
    });
  items.push({
    title: "Copy reference",
    icon: "doc.on.doc",
    onPress: () =>
      void Clipboard.setStringAsync(threadCopyReference(thread, machineHub().machineOfThread(thread.id) ?? undefined))
        .then(() => showToast("Reference copied"))
        .catch(() => showToast("Could not copy the reference")),
  });
  items.push({ title: "Export thread", icon: "arrow.down.circle", onPress: () => void exportThread(thread) });
  items.push(
    archived
      ? { title: "Unarchive thread", icon: "tray.and.arrow.up", onPress: () => void unarchiveThread(thread.id) }
      : { title: "Archive thread", icon: "archivebox", onPress: () => void archiveThread(thread.id, restoredSortTime(thread), thread.last_seq).catch(fail) },
  );
  return items;
}

// ---- ADE-99: moving a thread to another machine ----
/**
 * "Fork to another machine…" and "Continue on another machine…" for the thread menu. Empty with one machine, for a free chat or a
 * subagent, while the thread is moving, and when the thread's machine runs a version older than the gate (hidden, not disabled).
 */
export function useThreadMachineItems(thread: Thread | null | undefined): MenuItem[] {
  const view = useMachineView();
  return useMemo(() => {
    if (!thread || isSubagentThread(thread) || moveBanner(thread)) return [];
    const machine = machineHub().machineOfThread(thread.id);
    if (!machine || !machineParity(machine)) return [];
    const model = threadMachineModel({ machines: view.machines, projects: view.projects, threadMachine: machine, projectId: thread.project_id, gate: machineParity });
    if (!offersMachineMoves(model, view.machines.length)) return [];
    const open = (mode: "fork" | "move") => router.push({ pathname: "/fork-machine", params: { threadId: thread.id, mode } });
    return [
      { title: "Fork to another machine…", icon: "arrow.trianglehead.branch" as const, onPress: () => open("fork") },
      { title: "Continue on another machine…", icon: "arrow.triangle.swap" as const, onPress: () => open("move") },
    ];
  }, [thread, view]);
}
