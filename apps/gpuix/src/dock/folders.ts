// Files in a thread's additional folders (#997), as the Explorer opens them.
import type { ThreadRoot } from '../../../../packages/koko-client/src/types.ts'

/** A folder file's absolute path, which the thread's link reader opens read-only (`threads.files.read`). */
export function folderFile(folder: Pick<ThreadRoot, 'effective_path'>, path: string): string {
  const base = folder.effective_path.replace(/[\\/]+$/, '')
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return `${base}${sep}${sep === '\\' ? path.replace(/\//g, '\\') : path}`
}
