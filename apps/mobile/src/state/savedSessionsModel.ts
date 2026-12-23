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

export function savedSessionsCursor<S>(
  list: SavedSessionsList<S>,
  scope: string,
  query: string,
): string | null {
  return list.scope === scope && list.query === query ? list.cursor : null;
}

export function appendSavedSessionsPage<S>(
  list: SavedSessionsList<S>,
  scope: string,
  query: string,
  sessions: S[],
  cursor: string | null,
): SavedSessionsList<S> {
  if (list.scope !== scope || list.query !== query) return list;
  return { ...list, sessions: [...list.sessions, ...sessions], cursor };
}
