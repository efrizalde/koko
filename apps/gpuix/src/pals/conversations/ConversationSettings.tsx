// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// A Pal group's conversation settings (#248), inside the group's Settings view: the organizer who splits requests into a
// plan, whether a plan's next step starts by itself, and "Keep talking", which lets the Pals go on for a few rounds
// without the user. The view's Save button sends them with the rest of the group's settings.
import type { Pal, PalGroupMember, PalId } from '../../../../../packages/koko-client/src/types.ts'
import { PAL_GROUP_KEEP_TALKING_MAX_ROUNDS } from '../../../../../packages/koko-client/src/types.ts'
import { Select } from '../../kit/Select.tsx'
import { Switch } from '../../kit/Switch.tsx'
import { muted } from '../../nav/overlay.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { PalField } from '../Field.tsx'

export interface ConversationDraft {
  organizer: PalId | null
  keepTalking: boolean
  autoContinuePlan: boolean
}

const NO_ORGANIZER = 'none'

function ToggleRow({ title, description, checked, testId, onChange }: { title: string; description: string; checked: boolean; testId: string; onChange: (on: boolean) => void }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        <Label color={t.text} size={13} lineHeight={18}>{title}</Label>
        <Label color={muted(t, 0.65)} size={12} lineHeight={16}>{description}</Label>
      </div>
      <Switch checked={checked} aria-label={title} testId={testId} onCheckedChange={onChange} />
    </div>
  )
}

export function ConversationSettings({ draft, members, pals, onChange }: {
  draft: ConversationDraft
  members: readonly PalGroupMember[]
  pals: Map<PalId, Pal>
  onChange: (next: ConversationDraft) => void
}) {
  const options = [
    { value: NO_ORGANIZER, label: 'No organizer' },
    ...members.filter((member) => pals.has(member.pal_id)).map((member) => ({ value: member.pal_id, label: pals.get(member.pal_id)?.profile.name ?? 'Pal' })),
  ]
  const organizer = draft.organizer && members.some((member) => member.pal_id === draft.organizer) ? draft.organizer : NO_ORGANIZER
  return (
    <>
      <PalField
        label="Organizer"
        hint="The organizer splits work that needs several Pals into steps, and you start the plan. Without one, use Split the work in the composer."
        testId="group-settings-organizer"
      >
        <Select
          label="Organizer"
          options={options}
          value={organizer}
          testId="group-settings-organizer-select"
          onValueChange={(value) => onChange({ ...draft, organizer: !value || value === NO_ORGANIZER ? null : value })}
        />
      </PalField>
      <PalField label="Conversation" testId="group-settings-conversation">
        <ToggleRow
          title="Keep talking"
          description={`After a round, the Pals go on by themselves for up to ${PAL_GROUP_KEEP_TALKING_MAX_ROUNDS} more rounds.`}
          checked={draft.keepTalking}
          testId="group-settings-keep-talking"
          onChange={(keepTalking) => onChange({ ...draft, keepTalking })}
        />
        <ToggleRow
          title="Run plan steps in a row"
          description="The next step starts by itself when one is done."
          checked={draft.autoContinuePlan}
          testId="group-settings-auto-continue"
          onChange={(autoContinuePlan) => onChange({ ...draft, autoContinuePlan })}
        />
      </PalField>
    </>
  )
}
