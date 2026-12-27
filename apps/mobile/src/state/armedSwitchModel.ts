// The armed harness switches this phone picked itself (#218), saved by
// thread so an arm can still lapse after the app is killed and reopened:
// leaving the thread sends the lapse, but a kill sends nothing. Only picks
// made on this phone are saved, so reopening the phone never cancels an
// arm another client made and still has open.

/** The saved picks; anything unreadable reads as no picks. */
export function parseArmedSwitches(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const picks: Record<string, string> = {};
    for (const [threadId, armedId] of Object.entries(parsed))
      if (typeof armedId === "string" && armedId) picks[threadId] = armedId;
    return picks;
  } catch {
    return {};
  }
}

export function serializeArmedSwitches(picks: Record<string, string>): string {
  return JSON.stringify(picks);
}

/**
 * The arm to lapse when a thread is reopened, or null. It is stale only
 * when this phone saved that exact arm in an earlier run and has not seen
 * it live in this one: a pick made or read since launch is still open, and
 * a newer pick another client made carries a different identity.
 */
export function staleArmedSwitchId(
  saved: Record<string, string>,
  liveId: string | null | undefined,
  threadId: string,
  currentId: string | null | undefined,
): string | null {
  if (!currentId || liveId === currentId) return null;
  return saved[threadId] === currentId ? currentId : null;
}
