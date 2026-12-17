import { attachFileToComposer } from '../composer/store.ts'

/**
 * Files dropped on a sidebar row attach to that row's composer: a thread row to its thread
 * composer, a project row with an unsent draft to that draft. The attach is keyed to the row's
 * own draft key and queued by the composer store when the composer is not mounted yet, so files
 * never land in whichever composer happened to be open. Returns how many paths were queued.
 */
export function dropFilesOnRow(draftKey: string, paths: readonly string[] | undefined): number {
  const clean = (paths ?? []).filter((path) => typeof path === 'string' && path.length > 0)
  for (const path of clean) attachFileToComposer(draftKey, path)
  return clean.length
}
