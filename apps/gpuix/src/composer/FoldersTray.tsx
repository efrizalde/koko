// The new chat's Folders chip (#997): which of the project's additional folders the chat starts with, and at what
// access. Every reachable folder is in by default at the project's access; a folder can be left out, or a writable
// one narrowed to read-only for this chat. Nothing here can widen access. The menu says plainly when the harness,
// Full access or a worktree will give the chat less than picked, so what the person sees is what the agent gets.
// The choice lives in the draft (`draft.roots`) and reaches `threads.create` as `roots` only when it differs from
// the default (`rootsCreateParams`).
import {
  ROOTS_COPY,
  chatRoots,
  foldersChipLabel,
  reachableRoots,
  rootPick,
  rootsChoiceFor,
  setRootPick,
  type RootsChoice,
} from '../../../../packages/koko-client/src/projectRoots.ts'
import type { Project, ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { Checkbox } from '../kit/Checkbox.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { usePaneId } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { muted, PickerItem, PickerLabel, PickerMenu } from './Menu.tsx'
import { patchDraft, useComposer } from './store.ts'

/** The draft's folder choice for this project, and a setter. */
export function useRootsChoice(projectId: string) {
  const paneId = usePaneId()
  const stored = useComposer((d) => d.draft.roots)
  const choice = rootsChoiceFor(stored, projectId)
  return { choice, save: (next: RootsChoice) => patchDraft({ roots: next }, paneId) }
}

export function FoldersChip({ project, useWorktree, kind, fullAccess }: {
  project: Project
  useWorktree: boolean
  /** The harness the chat will run, when the draft names one. */
  kind?: ProviderKind | null
  fullAccess: boolean
}) {
  const t = useTheme()
  const { choice, save } = useRootsChoice(project.id)
  const roots = reachableRoots(project)
  if (!roots.length) return null
  const given = chatRoots(project, choice, { kind, fullAccess, worktree: useWorktree })
  const label = foldersChipLabel(given)
  return (
    <PickerMenu
      testId="tray-folders"
      side="top"
      align="start"
      sideOffset={8}
      width={320}
      trigger={(open) => <PickerChip bare icon={A.foldersPicker} motion="foldersPicker" open={open} truncate maxWidth={220} label={`Folders: ${label}`}>{label}</PickerChip>}
    >
      <PickerLabel>{ROOTS_COPY.menuTitle}</PickerLabel>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
        <Checkbox checked disabled aria-label={ROOTS_COPY.main} style={{ pointerEvents: 'none' }} />
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} lineHeight={20} truncate>{project.name}</Label>
          <Label color={muted(t, 0.6)} size={12} lineHeight={16}>{ROOTS_COPY.mainHint}</Label>
        </div>
      </div>
      {roots.map((root) => {
        const pick = rootPick(root, choice)
        const on = pick !== 'off'
        const entry = given.find((e) => e.root.id === root.id)
        const canEdit = (root.access ?? 'read_only') === 'read_write'
        return (
          <div key={root.id} style={{ display: 'flex', flexDirection: 'column' }}>
            <PickerItem
              id={`root:${root.id}`}
              testId={`tray-folders-${root.alias}`}
              keepOpen
              onSelect={() => save(setRootPick(choice, root, on ? 'off' : root.access ?? 'read_only'))}
              style={{ alignItems: 'flex-start', paddingTop: 5, paddingBottom: 5, opacity: 1 }}
            >
              <div style={{ display: 'flex', paddingTop: 2 }}><Checkbox checked={on} aria-label={root.alias} style={{ pointerEvents: 'none' }} /></div>
              <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                <Label color={t.text} lineHeight={20} truncate>{root.alias}</Label>
                <Label color={muted(t, 0.6)} size={12} lineHeight={16} truncate>{root.path}</Label>
                {entry?.note && <Label color={t.warning} size={12} lineHeight={16} style={{ maxWidth: 260 }}>{entry.note}</Label>}
              </div>
              <div style={{ display: 'flex', flexShrink: 0, paddingTop: 2 }}>
                <Label color={muted(t, 0.7)} size={12} lineHeight={16}>{!on ? 'Left out' : (entry?.access ?? pick) === 'read_write' ? 'Can edit' : 'Read-only'}</Label>
              </div>
            </PickerItem>
            {on && canEdit && !useWorktree && (
              <PickerItem
                id={`root-ro:${root.id}`}
                testId={`tray-folders-${root.alias}-read-only`}
                keepOpen
                onSelect={() => save(setRootPick(choice, root, pick === 'read_only' ? 'read_write' : 'read_only'))}
                style={{ paddingLeft: 34, paddingTop: 2, paddingBottom: 4 }}
              >
                <Checkbox checked={pick === 'read_only'} aria-label={`${root.alias}: read-only in this chat`} style={{ pointerEvents: 'none' }} />
                <Label color={muted(t, 0.8)} size={12} lineHeight={16}>Read-only in this chat</Label>
              </PickerItem>
            )}
          </div>
        )
      })}
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 4 }}>
        <Label color={muted(t, 0.6)} size={12} lineHeight={16} style={{ maxWidth: 296 }}>{ROOTS_COPY.footer}</Label>
      </div>
    </PickerMenu>
  )
}
