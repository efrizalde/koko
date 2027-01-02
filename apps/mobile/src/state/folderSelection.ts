// Bulk folder picking on the target computer (#997): selections are plain host
// paths, kept across directories while browsing and deduplicated, so the same
// folder picked from two parents joins the batch once. Pure; tested in
// tests/folder-selection.test.mjs.

/** Tick or untick one folder, keeping pick order. */
export function toggleFolder(selected: readonly string[], path: string): string[] {
  return selected.includes(path) ? selected.filter((p) => p !== path) : [...selected, path];
}

/** The last path segment, for a folder row title. */
export const folderName = (path: string): string =>
  path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** "Add 1 folder" / "Add 3 folders": the batch commit label. */
export const addFoldersLabel = (count: number): string =>
  count === 1 ? "Add 1 folder" : `Add ${count} folders`;

/**
 * New project commit label. One pick only fills the path field, so it says
 * so; several open the Main review under the batch label.
 */
export const newProjectPickLabel = (count: number): string =>
  count === 1 ? "Use this folder" : addFoldersLabel(count);

/**
 * Why no more folders can join: the cap counts additional folders only, so
 * the main folder sits on top of it. Matches the save blocker wording.
 */
export const additionalFoldersCap = (max: number): string =>
  `A project can have up to ${max} additional folders.`;

/** The picked folders other than Main, in pick order. */
export const restFolders = (selected: readonly string[], main: string): string[] =>
  selected.filter((path) => path !== main);

/**
 * Folders handed to the Folders editor after a new project is created, as a
 * JSON route param. Anything malformed reads as no folders, never a crash.
 */
export function parseInitialPaths(param: string | string[] | undefined): string[] {
  if (typeof param !== "string" || !param) return [];
  try {
    const value: unknown = JSON.parse(param);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((p): p is string => typeof p === "string" && !!p.trim()))];
  } catch {
    return [];
  }
}
