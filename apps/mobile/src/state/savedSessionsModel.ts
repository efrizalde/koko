// The saved sessions list belongs to one machine and agent scope. Rows stay
// visible while search text changes inside that scope, but a scope change
// hides them at once. The paging cursor is narrower: it only belongs to the
// scope and query that produced it.
export interface SavedSessionsList<S> {
  scope: string;
  query: string;
  sessions: S[];
  cursor: string | null;
}

export function visibleSavedSessions<S>(list: SavedSessionsList<S>, scope: string): S[] {
  return list.scope === scope ? list.sessions : [];
}

// The empty state only speaks when the load actually answered with no rows.
// A scoped error with no rows is the sole state, so "no sessions yet" never
// contradicts a failed load. Rows on screen keep the empty state hidden too,
// which leaves a same-scope search failure as rows plus its error banner.
export function savedSessionsShowsEmpty(sessionCount: number, scopedError: string): boolean {
  return sessionCount === 0 && !scopedError;
}

export function savedSessionsCursor<S>(
  list: SavedSessionsList<S>,
  scope: string,
  query: string,
): string | null {
  return list.scope === scope && list.query === query ? list.cursor : null;
}

export function appendSavedSessionsPage<S extends { id: string }>(
  list: SavedSessionsList<S>,
  scope: string,
  query: string,
  sessions: S[],
  cursor: string | null,
): SavedSessionsList<S> {
  if (list.scope !== scope || list.query !== query) return list;
  // Pages can overlap when the saved list shifts between reads, and rows are
  // keyed by id, so a session already shown never appends a second time.
  const seen = new Set(list.sessions.map((session) => session.id));
  const fresh = sessions.filter((session) => {
    if (seen.has(session.id)) return false;
    seen.add(session.id);
    return true;
  });
  // A cursor that comes back unchanged would fetch this same page forever.
  return {
    ...list,
    sessions: [...list.sessions, ...fresh],
    cursor: cursor === list.cursor ? null : cursor,
  };
}
