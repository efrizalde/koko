// "Migrate to project…": a thread started in the wrong project continues in the right one. Pick a project on the same
// machine; a new thread starts there on the same agent, seeded with the conversation and told the folder changed.
import { useMemo, useState } from 'react'
import type { Project } from '../../../../packages/koko-client/src/types.ts'
import { problemSentence } from '../problems/sentence.ts'
import { Icon } from '../icons.tsx'
import { machineOfProjectId, machineOfThreadId, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { HandoffTrailing } from './Handoff.tsx'
import { migrateThread } from './actions.ts'
import { migrationPathLabel, migrationTargets } from './migrate.ts'
import { migrateSpoken } from './migrateSpoken.ts'
import { N } from './glyphs.ts'
import { Dialog, DialogHeader, muted } from './overlay.tsx'
import { setNav, useNav } from './store.ts'

export function MigrateDialog() {
  const migrate = useNav((s) => s.migrate)
  if (!migrate) return null
  return <MigrateBody threadId={migrate.threadId} />
}

function MigrateBody({ threadId }: { threadId: string }) {
  const t = useTheme()
  const projects = useApp((s) => s.projects)
  const thread = useApp((s) => s.threads.find((x) => x.id === threadId))
  const [query, setQuery] = useState('')
  const [archive, setArchive] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const close = () => setNav({ migrate: null })
  const choices = useMemo(
    () => thread ? migrationTargets(projects, { projectId: thread.project_id, machine: machineOfThreadId(thread.id) }, (id) => machineOfProjectId(id), query) : [],
    [projects, thread, query],
  )
  const emptyText = !thread
    ? 'This thread is no longer listed.'
    : query.trim()
      ? 'No project matches.'
      : 'No other project on this machine. Add the right folder as a project first.'
  const spoken = migrateSpoken({ query, results: choices.length, emptyText })
  const pick = async (project: Project) => {
    if (busy) return
    setBusy(project.id)
    setError(null)
    try {
      await migrateThread(threadId, project.id, { archive })
      close()
    } catch (e) {
      setError(problemSentence(e, { action: 'migrate the thread' }))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Dialog onClose={close} width={448} testId="migrate-dialog">
      <div testId="migrate-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <DialogHeader
        title="Migrate to project"
        description="Starts a new thread in the project you pick, on the same agent. It gets the conversation so far and is told the folder changed."
        onClose={close}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 10 }}>
          <Checkbox checked={archive} onCheckedChange={setArchive} disabled={!!busy} aria-label="Archive the original thread" testId="migrate-archive" />
          <div onClick={() => !busy && setArchive((a) => !a)} style={{ display: 'flex', cursor: busy ? 'default' : 'pointer' }}>
            <Label color={muted(t, 1)} size={13}>Archive the original thread</Label>
          </div>
        </div>
        <SearchField size="lg" label="Search projects" autoFocus width="100%" value={query} testId="migrate-input" placeholder="Project name or folder" onChange={setQuery} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {choices.length === 0 && <Label color={muted(t, 1)}>{emptyText}</Label>}
          {choices.map((p) => {
            const lit = busy === p.id || hover === p.id
            return (
              <div
                key={p.id}
                testId={`migrate-${p.id}`}
                onMouseEnter={() => setHover(p.id)}
                onMouseLeave={() => setHover((h) => (h === p.id ? null : h))}
                onClick={() => void pick(p)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  paddingLeft: 10,
                  paddingRight: 10,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderRadius: 10,
                  cursor: busy ? 'default' : 'pointer',
                  opacity: busy && busy !== p.id ? 0.5 : 1,
                  ...(lit ? { backgroundColor: t.buttonSecondaryHover } : {}),
                }}
              >
                <Icon source={p.kind === 'group' ? N.folders : N.folder} size={16} color={muted(t, 1)} />
                <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                  <Label color={t.text} truncate>{p.name}</Label>
                  <Label color={muted(t, 1)} size={13} truncate>{migrationPathLabel(p.path)}</Label>
                </div>
                <HandoffTrailing busy={busy === p.id} hover={hover === p.id} />
              </div>
            )
          })}
        </div>
        {error && (
          <div role="alert" style={{ display: 'flex' }}>
            <Label color={t.red} size={13}>
              {error}
            </Label>
          </div>
        )}
      </div>
    </Dialog>
  )
}
