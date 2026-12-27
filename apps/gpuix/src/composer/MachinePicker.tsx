// The machine chip of a new chat's composer (design §6.1): where the chat runs. Rows in machine order: machines with a checkout
// of the project (an away one says "Offline · sends when it returns"), then the ones without, which offer project setup. The chip
// only exists while there is a choice (`useMachineTarget().show`), so one machine looks as the composer always did. The component
// itself always mounts in the new chat composer and hides its chip, so its failure announcer below is live before a failure lands.
import { problemLine } from '../problems/describe.ts'
import { glyphOfMachine } from '../machines/index.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { useEffect, useRef, useState } from 'react'
import { MachineSetupSheet } from '../provision/MachineSetupSheet.tsx'
import { machineHub } from '../machines/index.ts'
import { Label, useTheme } from '../ui.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { usePaneId, usePaneCompact } from '../state.ts'
import { useFooterFit } from './footerWidth.tsx'
import { CheckMark, PickerItem, PickerMenu } from './Menu.tsx'
import { MACHINE_WEIGHT_LABELS } from '../../../../packages/koko-client/src/machineBalance.ts'
import { useBalancePrefs } from '../machines/balancePrefs.ts'
import { chooseMachine, clearManualMachine, loadGroupPaths, type MachineTarget } from './machineTarget.ts'
import { loadMachineLists } from './store.ts'
import { finishMachineSetup } from './machineSetup.ts'
import { machinePickerSpoken } from './machinePickerSpoken.ts'

export function MachinePicker({ target, locked }: { target: MachineTarget; locked?: boolean }) {
  const t = useTheme()
  const paneId = usePaneId()
  const prefs = useBalancePrefs()
  const [setup, setSetup] = useState<string | null>(null)
  const [error, setError] = useState('')
  const picking = useRef(false)
  // Every machine that can be picked has its agents read once the chip shows, so choosing one paints its chips at once.
  // Hidden, the mount is only the announcer: no list reads a shown chip would not have made.
  const online = target.show ? target.choices.filter((choice) => choice.selectable && choice.state === 'online' && !choice.isLocal).map((choice) => choice.machineId).join(',') : ''
  useEffect(() => { for (const id of online ? online.split(',') : []) void loadMachineLists(id) }, [online])
  const chosen = target.chosen
  // As the mode chip: the label leaves in a narrow footer or a split pane, the glyph stays.
  const showLabel = useFooterFit().labels && !usePaneCompact()
  const errorLine = error || target.groupPathsError || ''
  // Mounted across shown and hidden states, so a failure that lands while
  // the picker is away still speaks instead of remounting with its text.
  // Absolute and 1 by 1, so the hidden mount adds no footer width or gap.
  const announcer = <div testId="machine-picker-announcer" role="status" aria-live="polite" aria-label={machinePickerSpoken(errorLine)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  // Same fragment shape shown and hidden, announcer first: changing the root
  // type would remount the live region, and a failure landing in the same
  // update that hides the chip would mount already carrying its text.
  return (
    <>
    {announcer}
    {target.show && chosen && <>
    <PickerMenu
      testId="machine-picker"
      side="top"
      align="end"
      width={304}
      padding={6}
      gap={2}
      disabled={locked}
      trigger={(open) => (
        <PickerChip bare truncate motion="machinePicker" open={open} chevron={showLabel} label={target.auto ? `Run on ${chosen.name}, picked automatically. ${target.reason ?? ''}` : `Run on ${chosen.name}`} lead={<MachineBadge glyph={glyphOfMachine(chosen.machineId)} size={16} />}>
          {showLabel ? <><Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{chosen.name}</Label>{target.auto && <Label color={t.textSecondary} size={12} lineHeight={18} style={{ flexShrink: 0 }}>Auto</Label>}</> : null}
        </PickerChip>
      )}
    >
      {target.balancing && (
        <PickerItem
          id="auto"
          testId="machine-auto"
          onSelect={() => { if (!target.auto) { setError(''); clearManualMachine(target.key, paneId) } }}
          style={{ minHeight: 40, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexGrow: 1, minWidth: 0 }}>
            <MachineBadge glyph={glyphOfMachine(chosen.machineId)} size={18} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexShrink: 1 }}>
              <Label color={t.text} weight={500} lineHeight={17.5} truncate>Auto</Label>
              <Label color={t.textSecondary} size={12} lineHeight={16} truncate>{target.auto ? target.reason : 'Balance new threads across machines'}</Label>
            </div>
          </div>
          <CheckMark color={t.text} visible={!!target.auto} />
        </PickerItem>
      )}
      {target.choices.map((choice) => {
        // While balancing picks, the Auto row carries the check; a second check on the picked machine
        // would read as two selections. Clicking that row still pins it by hand.
        const checked = choice.machineId === chosen.machineId && !target.auto
        return (
          <PickerItem
            key={choice.machineId}
            id={choice.machineId}
            testId={`machine-${choice.machineId}`}
            onSelect={() => {
              if (!choice.selectable && target.projectId) setSetup(choice.machineId)
              // Picking the machine balancing chose pins it by hand for this draft.
              else if (!checked || target.auto) { setError(''); chooseMachine(target.key, choice.machineId, paneId, chosen.machineId) }
              else if (target.groupPathsReady === false && target.projectId && !picking.current) {
                picking.current = true; setError('')
                void (async () => {
                  try {
                    await loadGroupPaths(target.projectId!, choice.machineId, paneId)
                  } catch (e) { setError(problemLine(e, { action: 'reach the project on that machine' })) }
                  finally { picking.current = false }
                })()
              }
            }}
            style={{ minHeight: 40, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexGrow: 1, minWidth: 0 }}>
              <MachineBadge glyph={glyphOfMachine(choice.machineId)} size={18} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexShrink: 1 }}>
                <Label color={t.text} weight={500} lineHeight={17.5} truncate>{choice.isLocal ? `${choice.name} (this computer)` : choice.name}</Label>
                <Label color={choice.state === 'online' ? t.textSecondary : t.textSecondary} size={12} lineHeight={16} truncate>{target.balancing && prefs.weights[choice.machineId] ? `${choice.detail} · ${MACHINE_WEIGHT_LABELS[prefs.weights[choice.machineId]!]}` : choice.detail}</Label>
              </div>
            </div>
            <CheckMark color={t.text} visible={checked} />
          </PickerItem>
        )
      })}
    </PickerMenu>
    {errorLine && <Label color={t.red} size={12} truncate>{errorLine}</Label>}
    {setup && target.projectId && <MachineSetupSheet projectId={target.projectId} targetId={setup} close={() => setSetup(null)} onReady={(plan) => {
      const hub = machineHub()
      return finishMachineSetup({ projectId: target.projectId!, targetId: setup, paneId, plan }, {
        refresh: (id) => hub.refreshMachineLists(id), projects: () => hub.view().projects, localMachineId: hub.localMachineId,
        paths: loadGroupPaths, providers: loadMachineLists, select: chooseMachine,
      })
    }} />}
    </>}
    </>
  )
}
