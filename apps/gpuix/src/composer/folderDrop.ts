// Folders dropped on (or picked for) the composer: a path reference, never an
// upload. That only works when the chat runs on this computer, so the folder
// the user sees is the folder the agent can read. The decision is machine
// identity, never an address: a forwarded loopback port reaching another
// machine is still another machine, and its disk is not this one.

/** Split dropped paths into folders (path references) and files (uploads). */
export function partitionDropPaths(
  paths: readonly string[],
  isDirectory: (path: string) => boolean,
): { folders: string[]; files: string[] } {
  const folders: string[] = []
  const files: string[] = []
  for (const path of paths) (isDirectory(path) ? folders : files).push(path)
  return { folders, files }
}

/**
 * Whether a folder on this computer can be referenced by path in this chat:
 * only when the chat's machine is this one. `remoteMachineName` names the
 * chat's machine when it is another one; unset means this computer.
 */
export const folderReferenceAllowed = (remoteMachineName: string | undefined): boolean => !remoteMachineName

/** Why a dropped folder cannot be a path reference in a remote chat, in place of an upload failure. */
export function remoteFolderExplanation(remoteMachineName: string, count: number): string {
  const folder = count === 1 ? 'That folder is' : 'Those folders are'
  return `${folder} on this computer, but this chat runs on ${remoteMachineName}, so a path reference would point at a folder ${remoteMachineName} cannot see. Mention a folder in the project with @ instead, or attach files to upload them.`
}
