// Settings › Memory (#248 §2): every scope of saved memories the daemon lists (`memory.scopes`), About you first, then each
// Pal's own, then each project's. Pick one to read, search, edit or delete its entries; edits apply to new conversations.
// Project memory is an experiment with its own switch, off by default; what it saved stays listed while it is off.
import { useRef, useState } from 'react'
import { memoryScopeKey } from '../../../../packages/koko-client/src/pals.ts'
import type { MemoryScopeInfo } from '../../../../packages/koko-client/src/types.ts'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Badge } from '../kit/Badge.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { clearMemory, useMemoryScopes } from '../pals/memory.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toast } from '../shell/toasts.tsx'
import { updateSettings, useSettings } from './store.ts'
import { SavedMemories } from '../pals/SavedMemories.tsx'
import { muted } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, Row, Section, SectionHeading, Select } from './controls.tsx'
import { SkeletonSection } from './skeletons.tsx'
import { MEMORY_NOTHING_SAVED, MEMORY_UNSUPPORTED, memoryScopeSpoken } from './memoryScopeSpoken.ts'

const counts = new Intl.NumberFormat()
const memoryCount = (entries: number) => (entries === 1 ? '1 memory' : `${counts.format(entries)} memories`)

const READERS: Record<MemoryScopeInfo['scope']['kind'], string> = {
  user: 'Shared by every Pal.',
  pal: 'Only this Pal reads them.',
  project: 'Shared by every agent in this project.',
}

/** Beside every heading that is only about project memory: it is still being tried out. */
const Experimental = () => <Badge variant="info" testId="memory-experimental">Experimental</Badge>

/** The project memory switch. Absent when the machine's Koko has no project memory. */
function ProjectMemorySwitch() {
  const { settings } = useSettings()
  if (!settings?.project_memory) return null
  return (
    <Section id="memory-project" title="Project memory" titleAccessory={<Experimental />}>
      <Row
        searchId="project-memory-enabled" title="Remember what agents learn"
        description="Koko saves the rules you give, decisions, fixes and finished work from your chats, and starts every new session in the same project with them, whichever agent runs it. It can still miss or misread things. Memories are kept on this machine."
      >
        <Switch testId="project-memory-enabled" aria-label="Remember what agents learn" checked={settings.project_memory.enabled} onCheckedChange={(enabled) => void updateSettings({ project_memory: { enabled } })} />
      </Row>
    </Section>
  )
}

/** Delete everything one project remembers, after asking. */
function DeleteAll({ info }: { info: MemoryScopeInfo }) {
  const [asking, setAsking] = useState(false)
  const remove = () => {
    clearMemory(info.scope).then(
      () => toast(`Deleted the memory of ${info.label}`),
      (error) => toast.error(problemSentence(error, { action: 'delete the memories' })),
    )
  }
  return (
    <>
      <Button variant="ghost" size="sm" danger testId="memory-delete-all" onClick={() => setAsking(true)}>Delete all</Button>
      <AlertDialog open={asking} onOpenChange={setAsking} width={420} testId="memory-delete-all-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete everything saved for “${info.label}”?`}</AlertDialogTitle>
          <AlertDialogDescription>{`Every agent in this project forgets ${info.entries === 1 ? 'its 1 memory' : `all ${memoryCount(info.entries)}`}. This can’t be undone.`}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose variant="outline" testId="memory-delete-all-cancel">Cancel</AlertDialogClose>
          <AlertDialogClose variant="destructive" testId="memory-delete-all-confirm" onClick={remove}>Delete all</AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialog>
    </>
  )
}

export function Memory() {
  const t = useTheme()
  const { scopes, loaded, unsupported } = useMemoryScopes()
  const { settings } = useSettings()
  const [chosen, setChosen] = useState<string | null>(null)
  // Until one is picked, the first that holds something: an empty "About you" would hide what a project saved. It stays
  // the one shown when another gets its first memory meanwhile.
  const shown = useRef<string | null>(null)
  const scopeOf = (key: string | null) => scopes.find((info) => memoryScopeKey(info.scope) === key)
  const current = scopeOf(chosen) ?? scopeOf(shown.current) ?? scopes.find((info) => info.entries > 0) ?? scopes[0]
  if (current?.entries) shown.current = memoryScopeKey(current.scope)
  const name = current ? (current.scope.kind === 'user' ? 'About you' : current.label) : null
  // The switch above says whether a project's memory is on: the list was read before a change to it.
  const enabled = current?.scope.kind === 'project' ? (settings?.project_memory?.enabled ?? current.enabled) : current?.enabled
  const description = current ? `${memoryCount(current.entries)}. ${READERS[current.scope.kind]}${enabled ? '' : current.scope.kind === 'project' ? ' Project memory is off, so agents don’t read them.' : ' Memory is off for it.'}` : null
  const announcer = <div role="status" aria-live="polite" aria-label={memoryScopeSpoken({ loaded, unsupported, name, description })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (unsupported) {
    return <>{announcer}<PageBlock><Label color={muted(t, 0.75)}>{MEMORY_UNSUPPORTED}</Label></PageBlock></>
  }
  if (!loaded) {
    return (
      <>
        {announcer}
        <ProjectMemorySwitch />
        <SkeletonSection
          blockKey="memory-loading-scope"
          testId="memory-loading"
          title="Whose memories"
          label="Loading memory scopes"
          rows={[{ titleWidth: 104, descWidth: 236, control: 'select' }]}
        />
        <SkeletonSection
          blockKey="memory-loading-entries"
          title="Saved memories"
          label="Loading saved memories"
          rows={[
            { titleWidth: 152, descWidth: 296 },
            { titleWidth: 124, descWidth: 260 },
            { titleWidth: 168, descWidth: 280 },
          ]}
        />
      </>
    )
  }
  if (!current) {
    return <>{announcer}<ProjectMemorySwitch /><PageBlock><Label color={muted(t, 0.75)}>{MEMORY_NOTHING_SAVED}</Label></PageBlock></>
  }
  const options = scopes.map((info) => ({ value: memoryScopeKey(info.scope), label: info.scope.kind === 'user' ? 'About you' : info.label }))
  return (
    <>
      {announcer}
      <ProjectMemorySwitch />
      <Section id="memory-scope" title="Whose memories">
        <Row
          title={name ?? ''}
          description={description ?? ''}
          testId="memory-scope-row"
        >
          {current.scope.kind === 'project' && <DeleteAll info={current} />}
          <Select value={memoryScopeKey(current.scope)} onChange={setChosen} options={options} label="Memories of" testId="memory-scope" />
        </Row>
      </Section>
      <SectionHeading id="memory-entries" title="Saved memories" titleAccessory={current.scope.kind === 'project' && <Experimental />} />
      <PageBlock>
        <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 30 }}>
          <SavedMemories key={memoryScopeKey(current.scope)} scope={current.scope} testId="settings-memories" />
        </div>
      </PageBlock>
    </>
  )
}
