// "New project" with several folders picked at once (#997): the picker order never decides which folder is
// Main, so this sheet asks. Create adds the Main folder as the project, then opens the Folders editor with
// the rest already in its draft; nothing else is granted until Save there.
import { homedir } from 'node:os'
import { useState } from 'react'
import { supportsProjectRoots } from '../../../../packages/koko-client/src/projectRoots.ts'
import { tildify } from '../groups/model.ts'
import { Button } from '../kit/Button.tsx'
import { RadioRow } from '../kit/RadioRow.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { isPrimary } from '../platform/keys.ts'
import { problemLine } from '../problems/describe.ts'
import { addProjectToCurrentSpace } from '../spaces/add.ts'
import { getClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { newProjectSpoken } from './newProjectSpoken.ts'
import { showDialog } from './store.ts'

const folderName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

export function NewProject({ paths, close }: { paths: string[]; close: () => void }) {
  const t = useTheme()
  const [main, setMain] = useState(paths[0])
  const [creating, setCreating] = useState<string | null>(null)
  const busy = creating !== null
  const [error, setError] = useState('')
  const supported = supportsProjectRoots(getClient()?.info?.features)
  const rest = paths.filter((path) => path !== main)

  const create = async () => {
    if (busy || !supported) return
    setCreating(folderName(main)); setError('')
    try {
      const project = await addProjectToCurrentSpace(main)
      if (project) showDialog({ kind: 'folders', projectId: project.id, initialPaths: rest })
      else close()
    } catch (e) {
      setError(problemLine(e, { action: 'add this project' }))
      setCreating(null)
    }
  }

  return (
    <Dialog onClose={() => { if (!busy) close() }} width={512} testId="new-project-folders">
      <div onKeyDown={(e) => { if (e.key === 'enter' && isPrimary(e.modifiers)) void create() }}>
        <div role="status" aria-live="polite" aria-label={newProjectSpoken({ creating })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        <DialogHeader title="New project" description={`${paths.length} folders picked. Choose the main folder.`} onClose={close} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16, paddingTop: 4 }}>
          <div role="radiogroup" aria-label="Main folder" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {paths.map((path) => (
              <RadioRow
                key={path}
                testId={`new-project-main-${folderName(path)}`}
                checked={path === main}
                title={folderName(path)}
                description={tildify(path, homedir())}
                disabled={busy}
                onSelect={() => setMain(path)}
              />
            ))}
          </div>
          <Label color={t.textTertiary} size={12} lineHeight={17}>
            {supported
              ? 'The main folder names the project and is where chats start. The others join as extra folders, reviewed before saving.'
              : 'Update Koko on this computer to add several folders at once. Cancel and pick one folder to add it now.'}
          </Label>
          {error && <div testId="new-project-error" role="alert"><Label color={t.red} size={12} lineHeight={17}>{error}</Label></div>}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
            <Button testId="new-project-cancel" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
            <Button testId="new-project-create" variant="primary" kbd="⌘↵" busy={busy} disabled={!supported} onClick={() => void create()}>
              Create
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
