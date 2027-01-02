import { attachFileToComposer } from './store.ts'

/**
 * Files dropped anywhere on a thread or new chat pane attach to that pane's composer, keyed by
 * the composer's own draft key, so a split pane never receives another pane's files. A pane with
 * no composer that can take files (archived, read-only, blocked, frozen) takes nothing.
 * Returns how many paths were handed to the composer.
 */
export function dropFilesOnPane(enabled: boolean, draftKey: string, paths: readonly string[] | undefined): number {
  if (!enabled) return 0
  const clean = (paths ?? []).filter((path) => typeof path === 'string' && path.length > 0)
  for (const path of clean) attachFileToComposer(draftKey, path)
  return clean.length
}

/** The drop surface shows only while files drag over a pane that can take them. */
export function paneDropShown(enabled: boolean, hovered: boolean): boolean {
  return enabled && hovered
}
