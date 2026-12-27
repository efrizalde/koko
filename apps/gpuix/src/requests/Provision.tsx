// "os-kdi doesn't have koko yet" (`koko_project_provision`): an agent delegated, forked or moved work to a machine without
// the repository, or asked with `koko_project_add_to_machine`. A closed form like the secret card: the folder on that machine
// (checked there, Choose… browses its folders), the env files to copy, then Add or Cancel. The daemon queues the provisioning
// and the waiting work goes on by itself; nothing is asked again.
import { useState } from 'react'
import type { ApprovalRequest, ProvisionCardInput } from '../../../../packages/koko-client/src/types.ts'
import { PROVISION_COPY as COPY, defaultEnvFiles, defaultPath, expandPath, pathAccepted, partialGroupDetail, provisionAddLabel, provisionAnswer } from '../../../../packages/koko-client/src/provision.ts'
import { Button } from '../kit/Button.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine } from '../machines/index.ts'
import { EnvFileList, FolderField, useProvisionPlan } from '../provision/parts.tsx'
import { fixtureClient } from '../provision/targets.ts'
import { respondApproval } from '../transcript/store.ts'
import { threadClient } from '../state.ts'
import { T } from '../transcript/glyphs.ts'
import { Label } from '../ui.tsx'
import { CardShell, HintText, Hints, RequestBody, RequestHeader, useCardTokens } from './Card.tsx'
import { keyboardAnswer } from './Panel.tsx'
import { clearProvisionRequestError, forgetProvisionRequestSpoken, offerProvisionRequestBusy, offerProvisionRequestError } from './provisionRequestSpoken.ts'
import { useProvisionRequestSpoken } from './useProvisionRequestSpoken.ts'

export function ProvisionRequestPanel({ approval, input, count, threadId }: { approval: ApprovalRequest; input: ProvisionCardInput; count: number; threadId: string }) {
  const k = useCardTokens()
  const { plan: asked } = input
  // The thread's own machine sent the card and is the source; it checks folders with the target.
  const [source] = useState(() => { try { return fixtureClient() ?? threadClient(threadId) } catch { return null } })
  const [path, setPath] = useState<string>(() => defaultPath(asked))
  const [env, setEnv] = useState<string[]>(() => defaultEnvFiles(asked.env_files))
  const { plan, check, checking } = useProvisionPlan(source, asked.project_id, asked.target.id, path, asked)
  const { spoken, busyAction, error } = useProvisionRequestSpoken(approval.id)
  const busy = busyAction !== null
  const view = plan ?? asked
  const ready = !busy && !checking && path.trim() !== '' && pathAccepted(check)
  const respond = async (add: boolean) => {
    if (busy || (add && !ready)) return
    const missing = (view.members ?? []).filter((member) => !member.present).length
    const action = add
      ? { busyLabel: COPY.adding(view.target.name), line: partialGroupDetail(view) ? `Adding the ${missing} missing ${missing === 1 ? 'repo' : 'repos'} of ${view.project_name} to ${view.target.name}.` : `Adding ${view.project_name} to ${view.target.name}.` }
      : { busyLabel: 'Cancelling…', line: `Cancelling the request to add ${view.project_name} to ${view.target.name}.` }
    // The busy offer claims the answer across panes, so a second press
    // cannot answer over this one, and it mirrors the pressed action.
    if (!offerProvisionRequestBusy(approval.id, action)) return
    try {
      await respondApproval(approval.id, add ? provisionAnswer(expandPath(path, view.target_home, view.target.os), env) : { decision: 'deny' })
      forgetProvisionRequestSpoken(approval.id)
    } catch { offerProvisionRequestError(approval.id) }
  }
  return (
    <CardShell testId="provision-request-panel" stealFocus={false}>
      <div testId="provision-request-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <RequestHeader glyph={T.laptop} title={partialGroupDetail(view) ?? COPY.cardTitle(view.target.name, view.project_name)} badge={count > 1 ? `1 of ${count}` : undefined} meta={input.reason || COPY.cardThen(input.then, view.target.name)}
        tileMark={<MachineBadge glyph={glyphOfMachine(view.target.id)} size={20} />} />
      <RequestBody style={{ gap: 12, marginTop: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Label color={k.t.textSecondary} size={12.5} lineHeight={18} weight={500}>{`${COPY.folder} on ${view.target.name}`}</Label>
          <FolderField testId="provision-card-folder" plan={view} path={path} onPath={(next) => { setPath(next); clearProvisionRequestError(approval.id) }} check={check} checking={checking} disabled={busy} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Label color={k.t.textSecondary} size={12.5} lineHeight={18} weight={500}>{COPY.envFiles}</Label>
          <EnvFileList plan={view} selected={env} onChange={setEnv} disabled={busy} />
        </div>
      </RequestBody>
      <Hints
        error={error}
        left={<HintText>{`${view.target.name} clones it, or ${view.source.name} sends it`}</HintText>}
        right={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="provision-decline" disabled={busy} onClick={() => void respond(false)}>{COPY.decline}</Button>
            <Button variant="primary" size="sm" swap onKeyboard={keyboardAnswer} kbd="↵" testId="provision-approve" disabled={!ready} onClick={() => void respond(true)}>{busyAction ? busyAction.busyLabel : provisionAddLabel(view)}</Button>
          </div>
        }
      />
    </CardShell>
  )
}
