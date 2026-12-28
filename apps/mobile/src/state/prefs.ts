// The reader's list preferences for one computer, kept across launches in a small
// JSON file (unread marks, dismissed attention, project order, open Older groups). Losing it is
// harmless: every field falls back to "nothing marked".
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { parseMentionReminders, type MentionReminder } from "../../../../packages/koko-client/src/mentionReminders.ts";
import { DelayedListPrefsWrites } from "./listPrefsWriteModel.ts";

export type ListPrefs = {
  /** Threads whose turn finished while nobody was looking. */
  unread: Record<string, true>;
  /** `last_seq` at which the reader waved a blocked or failed thread off. */
  attentionDismissals: Record<string, number>;
  /** Project ids in the reader's order; projects not listed follow by name. */
  projectOrder: string[];
  /** Projects whose Older group the reader opened; the rest stay folded. */
  olderOpen: Record<string, true>;
  /** Personal `@you` reminders in group threads (#443), independent of unread. */
  mentionReminders: MentionReminder[];
  /** The last deadline wake each thread reminded about (`snooze_woke_at`), so a reminder fires at most once per snooze. */
  snoozeWokeSeen: Record<string, string>;
};

export const EMPTY_PREFS: ListPrefs = { unread: {}, attentionDismissals: {}, projectOrder: [], olderOpen: {}, mentionReminders: [], snoozeWokeSeen: {} };

const fileFor = (environmentId: string) =>
  new File(Paths.document, `koko-list-${environmentId.replace(/[^A-Za-z0-9-]/g, "")}.json`);

export function readPrefs(environmentId: string): ListPrefs {
  if (Platform.OS === "web") return EMPTY_PREFS;
  try {
    const file = fileFor(environmentId);
    if (!file.exists) return EMPTY_PREFS;
    const value = JSON.parse(file.textSync()) as Partial<ListPrefs>;
    return {
      unread: value.unread && typeof value.unread === "object" ? value.unread : {},
      attentionDismissals:
        value.attentionDismissals && typeof value.attentionDismissals === "object" ? value.attentionDismissals : {},
      projectOrder: Array.isArray(value.projectOrder) ? value.projectOrder.filter((id) => typeof id === "string") : [],
      olderOpen: value.olderOpen && typeof value.olderOpen === "object" ? value.olderOpen : {},
      mentionReminders: parseMentionReminders(value.mentionReminders),
      snoozeWokeSeen:
        value.snoozeWokeSeen && typeof value.snoozeWokeSeen === "object"
          ? Object.fromEntries(Object.entries(value.snoozeWokeSeen).filter(([, at]) => typeof at === "string"))
          : {},
    };
  } catch {
    return EMPTY_PREFS;
  }
}

const writes = new DelayedListPrefsWrites<ListPrefs>((environmentId, prefs) => {
  try {
    const file = fileFor(environmentId);
    if (!file.exists) file.create();
    file.writeSync(JSON.stringify(prefs));
  } catch {
    // Preferences are a convenience; the next change tries again.
  }
});
/** Writes soon after the last change, once per machine. */
export function writePrefs(environmentId: string, prefs: ListPrefs) {
  if (Platform.OS === "web") return;
  writes.schedule(environmentId, prefs);
}

/** Cancel any pending write and delete every saved machine list prefs file on disk. */
export function clearAllPrefs() {
  writes.cancelAll();
  if (Platform.OS === "web") return;
  try {
    for (const entry of new Directory(Paths.document).list()) {
      if (entry instanceof File && entry.name.startsWith("koko-list-") && entry.name.endsWith(".json")) {
        entry.delete();
      }
    }
  } catch {
    // Best-effort cleanup on cache wipe.
  }
}

/** Cancel this machine's pending write and delete its saved list preferences on disk. */
export function clearPrefs(environmentId: string) {
  writes.cancel(environmentId);
  if (Platform.OS === "web") return;
  try {
    const file = fileFor(environmentId);
    if (file.exists) file.delete();
  } catch {
    // Best-effort cleanup on machine removal.
  }
}
