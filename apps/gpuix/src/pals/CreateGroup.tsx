// New group (#248 §3): a name, the Pals in it (one to six, in the order picked, which is the order they answer in) and who
// answers a message that mentions nobody. On success the group chat opens. Also the delete confirmation for a group.
import { useMemo, useRef, useState } from 'react'
import { PAL_GROUP_MAX_MEMBERS, type Pal, type PalGroup, type PalGroupReplyMode, type PalId } from '../../../../packages/koko-client/src/types.ts'
import { groupDraftProblems } from '../../../../packages/koko-client/src/palGroups.ts'
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { TextField } from '../kit/Field.tsx'
import { RadioRow } from '../kit/RadioRow.tsx'
import { Dialog, DialogHeader, muted, useDialogClose } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { Label, useTheme } from '../ui.tsx'
import { PalField } from './Field.tsx'
import { createGroupSpoken, deleteGroupSpoken } from './groupDialogsSpoken.ts'
import { closeCreateGroup, closeDeleteGroup, createGroup, deleteGroup, openGroup, useGroup, useGroupsUi } from './groups.ts'
import { PalAvatar } from './PalAvatar.tsx'
import { usePals } from './store.ts'

export const REPLY_MODES: { value: PalGroupReplyMode; title: string; description: string }[] = [
  { value: 'all', title: 'Every Pal answers', description: 'A message that mentions nobody goes to every active Pal.' },
  { value: 'mentioned', title: 'Only mentioned Pals answer', description: 'Pals answer when you @mention them.' },
]

export function CreateGroupDialog() {
  const open = useGroupsUi((s) => s.creating)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  if (!open) return null
  return (
    <Dialog onClose={() => { if (!busy && !inFlight.current) closeCreateGroup() }} width={520} testId="create-group">
      <CreateGroupForm busy={busy} setBusy={setBusy} inFlight={inFlight} />
    </Dialog>
  )
}

/** Pick Pals with a checkbox each; the order picked is kept. */
export function MemberPicker({ picked, onChange, testId, disabled = false }: { picked: readonly PalId[]; onChange: (next: PalId[]) => void; testId: string; disabled?: boolean }) {
  const t = useTheme()
  const pals = usePals((s) => s.pals)
  const listed = pals.filter((pal) => pal.status !== 'deleting' && pal.status !== 'archived')
  const toggle = (pal: Pal) => {
    if (disabled) return
    if (picked.includes(pal.id)) onChange(picked.filter((id) => id !== pal.id))
    else if (picked.length < PAL_GROUP_MAX_MEMBERS) onChange([...picked, pal.id])
  }
  if (listed.length === 0) return <Label color={muted(t, 0.7)} size={13}>Create a Pal first.</Label>
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {listed.map((pal) => {
        const checked = picked.includes(pal.id)
        const full = disabled || (!checked && picked.length >= PAL_GROUP_MAX_MEMBERS)
        return (
          <div key={pal.id} style={{ display: 'flex', alignItems: 'center', gap: 10, height: 32, paddingLeft: 4, paddingRight: 4, opacity: full ? 0.5 : 1 }}>
            <Checkbox checked={checked} disabled={full} aria-label={pal.profile.name} testId={`${testId}-${pal.id}`} onCheckedChange={() => toggle(pal)} />
            <div onClick={() => { if (!full) toggle(pal) }} style={{ display: 'flex', alignItems: 'center', gap: 10, flexGrow: 1, minWidth: 0, cursor: full ? 'default' : 'pointer' }}>
              <PalAvatar pal={pal} size={20} />
              <Label color={t.text} size={13} truncate style={{ flexGrow: 1 }}>{pal.profile.name}</Label>
              {pal.status === 'paused' && <Label color={muted(t, 0.6)} size={12}>Paused</Label>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function CreateGroupForm({ busy, setBusy, inFlight }: { busy: boolean; setBusy: (busy: boolean) => void; inFlight: { current: boolean } }) {
  const t = useTheme()
  const exit = useDialogClose()
  const [name, setName] = useState('')
  const [palIds, setPalIds] = useState<PalId[]>([])
  const [replyMode, setReplyMode] = useState<PalGroupReplyMode>('all')
  const [attempt, setAttempt] = useState(0)
  const [attempted, setAttempted] = useState(false)
  const [creating, setCreating] = useState<string | null>(null)
  const [error, setError] = useState('')
  const problems = useMemo(() => groupDraftProblems({ name, palIds }), [name, palIds])
  const close = () => { if (!busy && !inFlight.current) (exit ? exit(closeCreateGroup) : closeCreateGroup()) }
  const create = async () => {
    if (inFlight.current) return
    setAttempted(true)
    if (Object.keys(problems).length > 0) { setAttempt((n) => n + 1); setError(''); return }
    inFlight.current = true
    setBusy(true); setCreating(name.trim()); setError('')
    try {
      const group = await createGroup({ name: name.trim(), pal_ids: palIds, reply_mode: replyMode })
      closeCreateGroup()
      openGroup(group.id)
    } catch (e) {
      setError(problemSentence(e, { action: 'create the group' }))
    } finally {
      inFlight.current = false; setBusy(false); setCreating(null)
    }
  }
  return (
    <>
      <div key={attempt} testId="create-group-announcer" role="status" aria-live="polite" aria-label={createGroupSpoken({ creating, error, problems: attempted ? [problems.name, problems.members].filter((problem): problem is string => !!problem) : [] })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <DialogHeader title="New group" description="Talk with several Pals at once. They take turns answering." onClose={() => { if (!busy && !inFlight.current) closeCreateGroup() }} />
      <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 12 }}>
          <PalField label="Name" problem={attempted ? problems.name : null} testId="create-group-name">
            <TextField label="Name" placeholder="Launch team" value={name} invalid={attempted && !!problems.name} disabled={busy} autoFocus testId="create-group-name-input" onChange={setName} onSubmit={() => void create()} />
          </PalField>
          <PalField label="Pals" problem={attempted ? problems.members : null} hint={`Up to ${PAL_GROUP_MAX_MEMBERS}. They answer in the order you pick them.`} testId="create-group-members">
            <MemberPicker picked={palIds} onChange={setPalIds} testId="create-group-pal" disabled={busy} />
          </PalField>
          <PalField label="Who answers" testId="create-group-reply-mode">
            {REPLY_MODES.map((mode) => (
              <RadioRow key={mode.value} checked={replyMode === mode.value} title={mode.title} description={mode.description} disabled={busy} testId={`create-group-reply-${mode.value}`} onSelect={() => setReplyMode(mode.value)} />
            ))}
          </PalField>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 16 }}>
        {error ? <Label color={t.red} size={12} truncate style={{ flexGrow: 1 }}>{error}</Label> : <div style={{ flexGrow: 1 }} />}
        <Button variant="secondary" testId="create-group-cancel" disabled={busy} onClick={close}>Cancel</Button>
        <Button variant="primary" busy={busy} testId="create-group-create" onClick={() => void create()}>Create group</Button>
      </div>
    </>
  )
}

export function DeleteGroupDialog() {
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const id = useGroupsUi((s) => s.deleting)
  const group = useGroup(id)
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<PalGroup | null>(null)
  if (group && group !== shown) setShown(group)
  const current = group ?? shown
  if (!current) return null
  return (
    <AlertDialog open={!!id && !!group} onOpenChange={(open) => { if (!open && !busy && !inFlight.current) closeDeleteGroup() }} width={448} testId="delete-group">
      <DeleteGroupBody key={current.id} group={current} busy={busy} setBusy={setBusy} inFlight={inFlight} />
    </AlertDialog>
  )
}

function DeleteGroupBody({ group, busy, setBusy, inFlight }: { group: PalGroup; busy: boolean; setBusy: (busy: boolean) => void; inFlight: { current: boolean } }) {
  const [deleting, setDeleting] = useState<string | null>(null)
  const confirm = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true); setDeleting(group.name)
    const done = await deleteGroup(group)
    inFlight.current = false; setBusy(false); setDeleting(null)
    if (done) closeDeleteGroup()
  }
  return (
    <>
      <div testId="delete-group-announcer" role="status" aria-live="polite" aria-label={deleteGroupSpoken({ deleting })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <AlertDialogHeader>
        <AlertDialogTitle>{`Delete “${group.name}”?`}</AlertDialogTitle>
        <AlertDialogDescription>The group chat and each Pal’s conversation for it are removed. The Pals stay. This can’t be undone.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <Button variant="secondary" size="lg" autoFocus testId="delete-group-cancel" disabled={busy} onClick={closeDeleteGroup}>Cancel</Button>
        <Button variant="destructive" size="lg" busy={busy} testId="delete-group-confirm" onClick={() => void confirm()}>Delete group</Button>
      </AlertDialogFooter>
    </>
  )
}
