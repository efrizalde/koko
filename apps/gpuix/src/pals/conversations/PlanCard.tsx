// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// A Pal group's plan (#248), as a card in the timeline where the organizer proposed it: the status line, the steps (who,
// what, how far) and the actions the plan allows now (Start, Dismiss, Next step, Try again, Stop). While the plan is
// proposed, a step can be removed or given to another Pal. A plan that ended shows the steps it had, from its message.
import type { Pal, PalGroup, PalGroupMessage, PalGroupPlan, PalGroupPlanAction, PalId } from '../../../../../packages/koko-client/src/types.ts'
import { planActionLabel, planActions, planStatusLine, stepStatusLabel } from '../../../../../packages/koko-client/src/palGroupConversations.ts'
import { Button } from '../../kit/Button.tsx'
import { IconButton } from '../../kit/IconButton.tsx'
import { Select } from '../../kit/Select.tsx'
import { muted } from '../../nav/overlay.tsx'
import { N } from '../../nav/glyphs.ts'
import { ink, Label, useTheme } from '../../ui.tsx'
import { PalAvatar } from '../PalAvatar.tsx'
import { actOnPlan, editPlanStep } from './actions.ts'

const ACTION_ICON: Partial<Record<PalGroupPlanAction, string>> = { stop: N.stop, continue: N.arrowRight, retry: N.refresh }

export function PlanCard({ group, message, pals }: { group: PalGroup; message: PalGroupMessage; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const live = group.plan && group.plan.id === message.plan_id ? group.plan : null
  const nameOf = (palId: PalId) => pals.get(palId)?.profile.name ?? 'A Pal who left'
  const organizer = message.author.kind === 'pal' ? pals.get(message.author.pal_id) : undefined
  return (
    <div testId={`group-plan-${message.seq}`} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: ink(t, 0.08), backgroundColor: ink(t, 0.025) }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {organizer && <PalAvatar pal={organizer} size={20} />}
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flexGrow: 1 }}>
          <Label color={t.text} size={13} lineHeight={18} weight={600}>Plan</Label>
          <Label color={muted(t, 0.7)} size={12} lineHeight={16}>
            {live ? planStatusLine(live, nameOf) : `Proposed by ${organizer?.profile.name ?? 'a Pal who left'}`}
          </Label>
        </div>
      </div>
      {live ? <LiveSteps group={group} plan={live} pals={pals} /> : <Label color={muted(t, 0.8)} size={13} lineHeight={19}>{message.text ?? ''}</Label>}
      {live && planActions(live).length > 0 && (
        <div style={{ display: 'flex', gap: 8 }}>
          {planActions(live).map((action, index) => (
            <Button
              key={action}
              variant={index === 0 && action !== 'stop' ? 'primary' : 'secondary'}
              size="sm"
              icon={ACTION_ICON[action]}
              testId={`group-plan-${action}`}
              onClick={() => void actOnPlan(group, live, action)}
            >
              {planActionLabel(action)}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

function LiveSteps({ group, plan, pals }: { group: PalGroup; plan: PalGroupPlan; pals: Map<PalId, Pal> }) {
  const t = useTheme()
  const proposed = (plan.status ?? 'proposed') === 'proposed'
  const active = group.members.filter((member) => (member.status ?? 'active') === 'active' && pals.has(member.pal_id))
  const options = active.map((member) => ({ value: member.pal_id, label: pals.get(member.pal_id)?.profile.name ?? 'Pal' }))
  return (
    <div testId="group-plan-steps" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {plan.steps.map((step, index) => {
        const pal = pals.get(step.pal_id)
        const status = step.status ?? 'pending'
        const current = plan.current_step === index && plan.status !== 'proposed'
        const editable = proposed || (status === 'pending' && plan.status !== 'done' && plan.status !== 'cancelled')
        return (
          <div key={index} testId={`group-plan-step-${index}`} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
            <Label color={muted(t, 0.6)} size={12} style={{ width: 16 }}>{`${index + 1}.`}</Label>
            {pal ? <PalAvatar pal={pal} size={18} /> : <div style={{ width: 18, height: 18 }} />}
            {editable && options.length > 1 ? (
              <Select
                size="sm"
                label={`Who does step ${index + 1}`}
                options={options}
                value={step.pal_id}
                testId={`group-plan-step-${index}-pal`}
                onValueChange={(palId) => { if (palId && palId !== step.pal_id) void editPlanStep(group, plan, index, { kind: 'reassign', pal_id: palId }) }}
              />
            ) : (
              <Label color={t.text} size={13} weight={600}>{pal?.profile.name ?? 'A Pal who left'}</Label>
            )}
            <Label color={t.text} size={13} truncate style={{ flexGrow: 1, flexShrink: 1 }}>{step.task}</Label>
            {(step.pending_notes ?? 0) > 0 && <Label color={muted(t, 0.6)} size={11}>{`${step.pending_notes} new`}</Label>}
            {!proposed && <Label color={current ? t.text : muted(t, 0.6)} size={11} weight={current ? 600 : 400}>{stepStatusLabel(status)}</Label>}
            {proposed && plan.steps.length > 1 && (
              <IconButton icon={N.x} size="sm" label={`Remove step ${index + 1}`} testId={`group-plan-step-${index}-remove`} onClick={() => void editPlanStep(group, plan, index, { kind: 'remove' })} />
            )}
          </div>
        )
      })}
    </div>
  )
}
