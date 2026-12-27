// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Pal group conversations (#248): plan actions and step edits, and uploading the files a group message carries. Each
// action puts the group the daemon answers with back into the groups store, so the plan card updates at once.
import type {
  PalGroup,
  PalGroupAttachment,
  PalGroupPlan,
  PalGroupPlanAction,
  PalGroupPlanStepEdit,
} from '../../../../../packages/koko-client/src/types.ts'
import { toastProblem } from '../../problems/toast.ts'
import { getClient } from '../../state.ts'
import { uploadPath } from '../../composer/store.ts'
import { putGroup } from '../groups.ts'

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('Reconnect and try again.')
  return client
}

const ACTION_WORDS: Record<PalGroupPlanAction, string> = {
  start: 'start the plan',
  dismiss: 'dismiss the plan',
  continue: 'start the next step',
  retry: 'try the step again',
  stop: 'stop the plan',
}

export async function actOnPlan(group: PalGroup, plan: PalGroupPlan, action: PalGroupPlanAction): Promise<void> {
  try {
    putGroup(await requireClient().call('pals.groups.plan.act', { group_id: group.id, plan_id: plan.id, action }))
  } catch (error) {
    toastProblem(error, { action: ACTION_WORDS[action] })
  }
}

export async function editPlanStep(group: PalGroup, plan: PalGroupPlan, position: number, edit: PalGroupPlanStepEdit): Promise<void> {
  try {
    putGroup(await requireClient().call('pals.groups.plan.edit', { group_id: group.id, plan_id: plan.id, position, edit }))
  } catch (error) {
    toastProblem(error, { action: edit.kind === 'remove' ? 'remove the step' : 'give the step to another Pal' })
  }
}

/** Upload picked files to the connected daemon, for a group message. Throws so the composer can say what failed. */
export async function uploadGroupFiles(paths: readonly string[]): Promise<PalGroupAttachment[]> {
  const uploaded: PalGroupAttachment[] = []
  for (const path of paths) {
    const asset = await uploadPath(path)
    uploaded.push({ asset_id: asset.id, name: asset.name, media_type: asset.media_type, size: asset.size })
  }
  return uploaded
}
