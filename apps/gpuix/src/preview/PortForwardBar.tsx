// "Forward a port from…": pick a machine and the port of a server there; it opens in the Browser through a forward to this machine.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useMachines } from '../machines/index.ts'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { Menu, MenuItem } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { useTheme } from '../ui.tsx'
import { shortMachineName } from '../../../../packages/koko-client/src/forkMachine.ts'
import { parseForwardTarget } from './remote.ts'
import { openRemoteServer, previewState, setPreview, usePreview } from './store.ts'
import {
  claimPortForwardSpoken,
  finishPortForwardSpoken,
  nextPortForwardAnnouncer,
  offerPortForwardSpoken,
  portForwardHead,
  portForwardSpoken,
  releasePortForwardSpoken,
  subscribePortForwardSpoken,
} from './portForwardSpoken.ts'
import { A } from '../motion/actionGlyphs.ts'

/** The machines a server can be forwarded from: every other machine that is reachable now. */
export function useForwardSources() {
  return useMachines().filter((machine) => !machine.isLocal && !machine.offline)
}

/** Mounted with the Browser pane, outside the bar, so a landed forward closing the bar keeps its result. */
export function PortForwardAnnouncer({ threadId }: { threadId: string }) {
  const announcer = useRef(nextPortForwardAnnouncer())
  // A line claimed by another pane reads as absent here, so its release is
  // the change that wakes this announcer to claim it.
  const head = useSyncExternalStore(subscribePortForwardSpoken, () => {
    const next = portForwardHead(threadId)
    return next && (!next.claimedBy || next.claimedBy === announcer.current) ? next : null
  })
  const [label, setLabel] = useState('')
  useEffect(() => {
    if (!head || !claimPortForwardSpoken(threadId, head.id, announcer.current)) return
    let delivered = false
    setLabel('')
    const land = setTimeout(() => { delivered = true; setLabel(head.text) }, 50)
    const done = setTimeout(() => finishPortForwardSpoken(threadId, head.id, announcer.current), 650)
    return () => {
      clearTimeout(land)
      clearTimeout(done)
      if (delivered) finishPortForwardSpoken(threadId, head.id, announcer.current)
      else releasePortForwardSpoken(threadId, head.id, announcer.current)
    }
  }, [threadId, head?.id])
  return <div testId="preview-forward-announcer" role="status" aria-live="polite" aria-label={label} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

export function PortForwardBar({ threadId }: { threadId: string }) {
  const t = useTheme(), s = usePreview(threadId), sources = useForwardSources()
  const [port, setPort] = useState('')
  const chosen = sources.find((machine) => machine.machineId === s.forwardMachine) ?? sources[0]
  const close = () => setPreview(threadId, { forwardOpen: false })
  const submit = () => {
    if (!chosen || previewState(threadId).busy) return
    const target = parseForwardTarget(port)
    if ('error' in target) {
      setPreview(threadId, { error: target.error })
      offerPortForwardSpoken(threadId, portForwardSpoken({ state: 'invalid', error: target.error }))
      return
    }
    const machine = { id: chosen.machineId, name: shortMachineName(chosen.name), port: target.port, path: target.path }
    void openRemoteServer(threadId, machine, false, 'manual').then((opened) => {
      if (opened) close()
      if (opened === undefined) return
      const settled = previewState(threadId)
      // A newer open replaced this attempt while it ran; its result is not this bar's to speak.
      if (settled.attemptedMachine !== machine && settled.entries[settled.index]?.machine !== machine) return
      if (settled.load.phase === 'waiting') offerPortForwardSpoken(threadId, portForwardSpoken({ state: 'waiting', machine: machine.name, port: machine.port, error: settled.load.error }))
      else if (settled.load.phase === 'blocked') offerPortForwardSpoken(threadId, portForwardSpoken({ state: 'blocked', machine: machine.name, port: machine.port }))
      else if (opened) offerPortForwardSpoken(threadId, portForwardSpoken({ state: 'ready', machine: machine.name, port: machine.port }))
      else offerPortForwardSpoken(threadId, portForwardSpoken({ state: 'failed', error: settled.error ?? (settled.load.phase === 'error' ? settled.load.message : undefined) ?? `Could not forward port ${machine.port} from ${machine.name}.` }))
    })
  }
  return <div testId="preview-forward-bar" style={{ display: 'flex', alignItems: 'center', height: 36, gap: 6, paddingLeft: 8, paddingRight: 6, flexShrink: 0, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
    {chosen ? <Menu testId="preview-forward-machine" trigger={(open) => <PickerChip size="sm" square open={open}>{shortMachineName(chosen.name)}</PickerChip>}>
      {sources.map((machine) => <MenuItem key={machine.machineId} id={machine.machineId} label={shortMachineName(machine.name)} checked={machine.machineId === chosen.machineId} onSelect={() => setPreview(threadId, { forwardMachine: machine.machineId })} />)}
    </Menu> : <Button size="sm" variant="ghost" disabled>No other machine is online</Button>}
    <TextField size="sm" testId="preview-forward-port" label="Port" value={port} placeholder="Port, such as 5173" onChange={setPort} onSubmit={submit} shell={{ flexGrow: 1, minWidth: 0 }} />
    <Button size="sm" variant="primary" testId="preview-forward-go" disabled={!chosen || !port.trim() || s.busy} onClick={submit}>Forward</Button>
    <IconButton icon={A.closePortForward} motion="closePortForward" label="Close" size="sm" onClick={close} />
  </div>
}
