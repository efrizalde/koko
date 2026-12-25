// The Pals dialogs, mounted once over the workspace: New Pal, a Pal's settings drawer, the delete confirmation, a saved
// memory opened in place from a reply's receipt, the package and move dialogs, and the group chats (New group, a group's drawer, its delete confirmation).
import { useState } from 'react'
import { Sheet } from '../kit/Sheet.tsx'
import { CreateGroupDialog, DeleteGroupDialog } from './CreateGroup.tsx'
import { CreatePalDialog } from './CreatePal.tsx'
import { GroupSettingsSheet } from './GroupChat.tsx'
import { usePalGroupsFeed } from './groups.ts'
import { DeletePalDialog } from './DeletePal.tsx'
import { PalOnboardingDialog } from './Onboarding.tsx'
import { PalDragLayer } from './palReorder.tsx'
import { PalSettingsDrawer } from './PalSettings.tsx'
import { MemoryEntryEditor } from './SavedMemories.tsx'
import { closeMemoryEntry, usePals, usePalsUi, type PalsUi } from './store.ts'
import { TransferDialogs } from './transfer/TransferDialogs.tsx'

export function PalsLayer() {
  const supported = usePals((s) => s.supported)
  if (supported !== true) return null
  return (
    <>
      <PalOnboardingDialog />
      <CreatePalDialog />
      <PalSettingsDrawer />
      <DeletePalDialog />
      <MemoryEntrySheet />
      <TransferDialogs />
      <GroupsLayer />
      <PalDragLayer />
    </>
  )
}

function GroupsLayer() {
  usePalGroupsFeed()
  return (
    <>
      <CreateGroupDialog />
      <GroupSettingsSheet />
      <DeleteGroupDialog />
    </>
  )
}

function MemoryEntrySheet() {
  const entry = usePalsUi((s) => s.entry)
  // The sheet keeps its entry while it slides out.
  const [shown, setShown] = useState<PalsUi['entry']>(null)
  if (entry && entry !== shown) setShown(entry)
  const current = entry ?? shown
  return (
    <Sheet open={!!entry} onOpenChange={(open) => { if (!open) closeMemoryEntry() }} width={520} testId="memory-entry-sheet">
      {current && (
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflowY: 'scroll' }}>
          <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 24, paddingRight: 24, paddingTop: 16, paddingBottom: 24, flexShrink: 0 }}>
            <MemoryEntryEditor key={`${current.scope.kind}:${current.name}`} scope={current.scope} name={current.name} backLabel="Close" onBack={closeMemoryEntry} testId="receipt-entry" />
          </div>
        </div>
      )}
    </Sheet>
  )
}
