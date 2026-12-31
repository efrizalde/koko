import { isGroupProject } from '../../../../packages/koko-client/src/groups.ts'
import { projectRoots } from '../../../../packages/koko-client/src/projectRoots.ts'
import {
  DEFAULT_BUILD_OUTPUT_FOLDERS,
  isFreeChatProject,
  type Project,
  type ProjectsRootsApplyParams,
  type RootAccess,
  type Space,
  type ThreadCleanupSettings,
} from '../../../../packages/koko-client/src/types.ts'

export type WorktreeDefaultChoice = 'inherit' | 'on' | 'off'

export interface ProjectSummaryBadge {
  key: string
  label: string
  variant: 'info' | 'outline' | 'warning'
}

/** The folder list as people type it: names separated by commas or spaces. */
export function parseFolders(text: string): string[] {
  const names = text
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter((name) => name && name !== '.' && name !== '..' && name !== '.git' && !/[\\/]/.test(name))
  return [...new Set(names)]
}

export function folderText(cleanup: ThreadCleanupSettings): string {
  return (cleanup.build_output_folders?.length ? cleanup.build_output_folders : DEFAULT_BUILD_OUTPUT_FOLDERS).join(', ')
}

/** The last path component, for a worktree with no thread. */
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

/** Exclude Free Chat and apply an optional filter query across name, path, repos, folders, and prefix. */
export function visibleProjects(projects: readonly Project[], query: string): Project[] {
  const real = projects.filter((project) => !isFreeChatProject(project.id))
  const needle = query.trim().toLowerCase()
  if (!needle) return real
  return real.filter((project) => {
    if (project.name.toLowerCase().includes(needle)) return true
    if (project.path.toLowerCase().includes(needle)) return true
    if (project.task_prefix?.toLowerCase().includes(needle)) return true
    if (project.members?.some((member) => member.name.toLowerCase().includes(needle) || member.path.toLowerCase().includes(needle))) return true
    if (project.roots?.some((root) => root.alias.toLowerCase().includes(needle) || root.path.toLowerCase().includes(needle))) return true
    return false
  })
}

export function worktreeDefaultChoice(value: boolean | null | undefined): WorktreeDefaultChoice {
  if (value === true) return 'on'
  if (value === false) return 'off'
  return 'inherit'
}

export function worktreeDefaultValue(choice: WorktreeDefaultChoice): boolean | null {
  if (choice === 'on') return true
  if (choice === 'off') return false
  return null
}

/** Validate a task key prefix: 2 to 5 ASCII letters A-Z, uppercased. */
export function validateTaskPrefix(input: string): { ok: true; value: string } | { ok: false; message: string } {
  const normalized = input.trim().toUpperCase()
  if (!/^[A-Z]{2,5}$/.test(normalized)) {
    return { ok: false, message: 'Use 2 to 5 letters A to Z.' }
  }
  return { ok: true, value: normalized }
}

/** Compact badges displayed on a project's accordion header. */
export function projectSummaryBadges(project: Project, spaces: readonly Space[]): ProjectSummaryBadge[] {
  const badges: ProjectSummaryBadge[] = []
  const group = isGroupProject(project)
  const members = project.members ?? []
  const roots = projectRoots(project)
  if (group) {
    badges.push({ key: 'repos', label: `${members.length} ${members.length === 1 ? 'repo' : 'repos'}`, variant: 'info' })
  }
  if (roots.length > 0) {
    badges.push({ key: 'folders', label: `+${roots.length} ${roots.length === 1 ? 'folder' : 'folders'}`, variant: 'info' })
  }
  if (spaces.length > 1 && project.space_id) {
    const space = spaces.find((item) => item.id === project.space_id)
    if (space) badges.push({ key: 'space', label: space.name, variant: 'outline' })
  }
  const hasMissing = members.some((member) => member.status !== 'ok') || roots.some((root) => root.status !== 'ok')
  if (hasMissing) {
    badges.push({ key: 'missing', label: 'Missing folder', variant: 'warning' })
  }
  return badges
}

/** Build a `projects.roots.apply` payload updating one extra folder's access level. */
export function rootAccessApplyParams(project: Project, rootId: string, access: RootAccess): ProjectsRootsApplyParams {
  return {
    project_id: project.id,
    expected_revision: project.roots_revision ?? 0,
    roots: projectRoots(project).map((root) => ({
      id: root.id,
      path: root.path,
      alias: root.alias,
      access: root.id === rootId ? access : (root.access ?? 'read_only'),
    })),
  }
}

/** Build a `projects.roots.apply` payload removing one extra folder from the project. */
export function rootRemoveApplyParams(project: Project, rootId: string): ProjectsRootsApplyParams {
  return {
    project_id: project.id,
    expected_revision: project.roots_revision ?? 0,
    roots: projectRoots(project)
      .filter((root) => root.id !== rootId)
      .map((root) => ({
        id: root.id,
        path: root.path,
        alias: root.alias,
        access: root.access ?? 'read_only',
      })),
  }
}
