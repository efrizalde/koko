// "Migrate to project…" without the app around it: which projects a thread can move to, and the first message the new
// thread gets (`actions.ts` `migrateThread`, `Migrate.tsx`).
import { isFreeChatProject, type Project } from '../../../../packages/koko-client/src/types.ts'
import { truncateMiddle } from '@/lib/truncate'

/** Projects a thread can move to: on its own machine, not the one it is in, not free chat. Filtered by name or folder. */
export function migrationTargets(projects: readonly Project[], from: { projectId: string; machine: string | undefined }, machineOf: (id: string) => string | undefined, query: string): Project[] {
  const q = query.trim().toLowerCase()
  return projects.filter((p) =>
    p.id !== from.projectId &&
    !isFreeChatProject(p.id) &&
    machineOf(p.id) === from.machine &&
    (!q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)),
  )
}

/** A project folder as the picker shows it. Long paths lose their middle, so folders that share a prefix still differ. */
export function migrationPathLabel(path: string): string {
  return truncateMiddle(path, 48)
}

/** The first message of a migrated thread: where the conversation was, where it continues, and the transcript. */
export function migrationSeed(from: { name: string | null; path: string }, to: { name: string; path: string }, transcript: string): string {
  const was = from.name ? `${from.name} (\`${from.path}\`)` : `\`${from.path}\``
  return [
    `This conversation was started in the wrong project: ${was}. It now continues in ${to.name} (\`${to.path}\`); your working directory belongs to that project.`,
    'Files, paths and commands in the transcript below refer to the old folder. Work only in this project from now on, and check anything the earlier turns assumed about the code against this one before relying on it.',
    'Do not redo work that still applies here. If the last request is already done, ask what to do next.',
    '',
    'Transcript so far:',
    '',
    transcript || '(no messages yet)',
  ].join('\n')
}
