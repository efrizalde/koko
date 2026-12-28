// The archive confirmation names the thread it will archive, so a mis-tap in a long list can be
// caught before confirming. Pure, so the wording is tested alone.
import { clipGraphemesWithin } from "../../../../packages/koko-client/src/text.ts";

/** One line, bounded: a long title truncates instead of pushing the rest of the message away. */
export function archiveTitleLine(title: string): string {
  const oneLine = title.replace(/\s+/g, " ").trim();
  return clipGraphemesWithin(oneLine, 80);
}

/**
 * The confirmation message: the thread's title first, then how many finished child threads
 * archive with it. The title stays visible in both forms.
 */
export function archiveConfirmMessage(title: string, children: number): string {
  const named = archiveTitleLine(title);
  const head = named ? `“${named}”\n\n` : "";
  return children
    ? `${head}${children} finished child thread${children === 1 ? "" : "s"} will archive with it. You can find them in the Archived filter in Threads.`
    : `${head}You can find it in the Archived filter in Threads.`;
}
