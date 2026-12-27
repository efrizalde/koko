import { Working } from '../kit/Working.tsx'
import { useGpuix, type ImgInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { attachFileToComposer } from '../composer/store.ts'
import { glyph } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { useElementBounds } from '../native/layout-hooks.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { N } from '../nav/glyphs.ts'
import { readClipboardText } from '../platform/os.ts'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { threadSyncKey, useApp } from '../state.ts'
import { parseSize } from '../transcript/images.tsx'
import { Label, useTheme } from '../ui.tsx'
import { deviceHub, devices, screenshot, startDevice, streamDevice, type Device, type Hub, type Input } from './hub.ts'
import { deviceSpoken, NO_DEVICES } from './deviceSpoken.ts'
import { getDock, subscribeDock } from '../dock/store.ts'
import { A } from '../motion/actionGlyphs.ts'

export const deviceIcon = glyph('smart-phone-01')
const row = { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 } as const
const column = { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 } as const
interface Connection { hub: Hub; device: Device }
const connections = new Map<string, Connection & { disconnect: () => void }>()

export function DevicePanel({ threadId }: { threadId: string }) {
  const t = useTheme(), machine = useApp(s => s.selectedMachineId)
  const scope = `${activeEnvironment().id}:${threadSyncKey(threadId, machine)}`
  const [live, setLive] = useState(() => connections.get(scope))
  const [address, setAddress] = useState(live?.hub.base ?? 'http://127.0.0.1:3400')
  const addressRef = useRef(address)
  addressRef.current = address
  const [token, setToken] = useState(live?.hub.token ?? '')
  const [list, setList] = useState<Device[] | null>(null)
  const [error, setError] = useState<string | Failure>(''), [busy, setBusy] = useState('')
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => operation.current?.abort(), [])
  async function connect(device?: Device) {
    operation.current?.abort()
    const next = new AbortController()
    operation.current = next
    setBusy(device ? `Opening ${device.name}…` : 'Looking for devices…'); setError('')
    try {
      const hub = deviceHub(address, token)
      if (device) {
        const opened = await startDevice(hub, device, next.signal)
        if (next.signal.aborted) return
        const disconnect = () => { off(); connections.delete(scope) }
        const off = subscribeDock(() => {
          if (!getDock(threadId, machine).tabs.includes('devices')) disconnect()
        })
        const selection = { hub, device: opened, disconnect }
        connections.set(scope, selection); setLive(selection)
      } else {
        setList(null)
        const { rows, warnings } = await devices(hub, next.signal)
        if (next.signal.aborted) return
        setList(rows); setError(warnings ? failure('list all devices', new Error(warnings)) : '')
      }
    } catch (e) { if (!next.signal.aborted) setError(failure(device ? 'open the device' : 'find devices', e)) }
    finally { if (!next.signal.aborted) setBusy('') }
  }
  if (live) return <DeviceView connection={live} threadId={threadId} disconnect={() => {
    live.disconnect(); setLive(undefined); setList(null); setToken(''); setError('')
  }} />
  return <virtual-list testId="device-picker" style={{ flexGrow: 1, minHeight: 0, width: '100%' }}>
    <div style={{ ...column, position: 'relative', padding: 16, gap: 12 }}>
      <div testId="device-announcer" role="status" aria-live="polite" aria-label={deviceSpoken({ busy, count: list ? list.length : null })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Label color={t.text} weight={600} size={14}>Expo Device Hub</Label>
      <Label size={12} color={t.textSecondary} lineHeight={18}>Start expo-device-hub on the device host. For a remote machine, use HTTPS or forward its port to localhost.</Label>
      <TextField testId="device-address" label="Device Hub address" value={address} disabled={!!busy} onChange={value => { setAddress(value); setToken(''); setList(null); setError('') }} />
      <div style={row}>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => {
          if (token) { setToken(''); setList(null); return }
          const destination = address
          void readClipboardText().then(value => {
            if (destination !== addressRef.current) return
            const secret = value.trim()
            if (!secret || /\s|:\/\//.test(secret)) return setError('Copy the session token only, not the hub URL.')
            setToken(secret); setError(''); setList(null)
          }, () => setError('Could not read the clipboard.'))
        }}>{token ? 'Clear token' : 'Paste token'}</Button>
        <div style={{ flexGrow: 1 }} />
        {busy ? <Button size="sm" onClick={() => { operation.current?.abort(); setBusy('') }}>Cancel</Button>
          : <Button size="sm" testId="device-connect" variant="primary" onClick={() => void connect()}>{list ? 'Refresh' : 'Find devices'}</Button>}
      </div>
      {busy && <Label size={12} color={t.textSecondary}>{busy}</Label>}
      {typeof error === 'string' ? !!error && <div role="alert"><Label size={12} color={t.red} lineHeight={18}>{error}</Label></div>
        : <ProblemLine error={error.error} action={error.action} retry={error.action === 'open the device' ? undefined : () => void connect()} />}
      {list?.length === 0 && <Label size={13} color={t.textSecondary}>{NO_DEVICES}</Label>}
      {list?.map(device => <div key={`${device.platform}:${device.id}`} style={{ ...row, borderTopWidth: 1, borderColor: t.surfaceDivider, paddingTop: 12 }}>
        <div style={column}><Label color={t.text} size={13} weight={500} truncate>{device.name}</Label><Label size={12} color={t.textSecondary} truncate>{`${device.platform === 'ios' ? 'iOS' : 'Android'} · ${device.version} · ${device.physical ? 'Physical device' : device.booted ? 'Running' : 'Off'}`}</Label></div>
        <Button size="sm" disabled={!!busy} onClick={() => void connect(device)}>{device.booted ? 'Open' : 'Start'}</Button>
      </div>)}
    </div>
  </virtual-list>
}

function DeviceView({ connection, threadId, disconnect }: { connection: Connection; threadId: string; disconnect: () => void }) {
  const { hub, device } = connection
  const t = useTheme(), { renderer } = useGpuix()
  const image = useRef<ImgInstance | null>(null), send = useRef<((input: Input) => void) | null>(null)
  const [visible, setVisible] = useState(isWindowVisible), [epoch, setEpoch] = useState(0)
  const [enabled, setEnabled] = useState(false), [error, setError] = useState<unknown>(null), [status, setStatus] = useState('')
  const [captureError, setCaptureError] = useState<unknown>(null)
  const [aspect, setAspect] = useState(0), bounds = useElementBounds('device-viewport')?.rect
  const capture = useRef<AbortController | null>(null)
  const touch = useRef<{ x: number; y: number } | null>(null)
  useEffect(() => onWindowVisibility(setVisible), [])
  useEffect(() => () => capture.current?.abort(), [])
  useEffect(() => {
    if (!visible || !renderer) return
    setEnabled(false); setError(null); setAspect(0)
    let lastAspect = 0
    const stream = streamDevice(hub, device, jpeg => {
      if (!image.current) return
      const size = parseSize(jpeg)
      if (!size?.height || !size.width || size.width * size.height > 32_000_000) throw new Error('Unsupported device video dimensions.')
      const ratio = size.width / size.height
      if (lastAspect !== ratio) { lastAspect = ratio; setAspect(ratio) }
      renderer.setImage?.(image.current.id, jpeg)
    }, setEnabled, cause => { setEnabled(false); setError(cause) })
    send.current = stream.send
    return () => {
      if (touch.current) stream.send({ type: 'end', ...touch.current })
      touch.current = null; send.current = null; stream.stop()
    }
  }, [hub, device, visible, epoch, renderer])
  async function attach() {
    if (capture.current) return
    const current = new AbortController(); capture.current = current
    setCaptureError(null); setStatus('Capturing…')
    try {
      const { data, ext } = await screenshot(hub, device, current.signal)
      const file = join(tmpdir(), `koko-device-${crypto.randomUUID()}.${ext}`)
      await writeFile(file, data, { mode: 0o600, flag: 'wx', signal: current.signal })
      if (current.signal.aborted) return
      const attached = attachFileToComposer(`thread:${threadId}`, file)
      setStatus(attached ? 'Screenshot attached to draft' : 'Screenshot queued for the draft')
    } catch (e) { if (!current.signal.aborted) { setStatus(''); setCaptureError(e) } }
    finally { capture.current = null }
  }
  const width = bounds ? Math.min(bounds.width, bounds.height * aspect) : 0, height = aspect ? width / aspect : 0
  function point(type: 'begin' | 'move' | 'end', event: { x?: number; y?: number }) {
    if (!enabled || !bounds || !width || (type !== 'begin' && !touch.current)) return
    const x = ((event.x ?? 0) - bounds.x - (bounds.width - width) / 2) / width
    const y = ((event.y ?? 0) - bounds.y - (bounds.height - height) / 2) / height
    if (type === 'begin' && (x < 0 || x > 1 || y < 0 || y > 1)) return
    const position = { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }
    touch.current = type === 'end' ? null : position
    send.current?.({ type, ...position })
  }
  return <div style={{ ...column, padding: 12, gap: 10 }}>
    <div style={row}>
      <div style={column}><Label color={t.text} size={13} weight={600} truncate>{device.name}</Label><Label size={11} color={t.textSecondary} truncate>{new URL(hub.base).host}</Label></div>
      <Button size="sm" onClick={() => void attach()} disabled={!!capture.current}>Attach screenshot</Button>
      <IconButton label="Disconnect" icon={A.disconnectDevice} onClick={disconnect} />
    </div>
    <div testId="device-viewport" style={{ ...column, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}
      onMouseDown={e => { if (!e.button) point('begin', e) }} onMouseMove={e => point('move', e)} onMouseUp={e => point('end', e)} onMouseLeave={e => point('end', e)}>
      <img ref={image} alt={device.name} objectFit="contain" style={{ width, height, pointerEvents: 'none' }} />
      {!aspect && !error && <Working size={14} label="Connecting" />}
    </div>
    {!!error && <ProblemLine error={error} action="connect to the device" retry={() => setEpoch(n => n + 1)} />}
    {!!captureError && <ProblemLine error={captureError} action="capture a screenshot" retry={() => void attach()} />}
    {!!status && <Label size={12} color={t.textSecondary}>{status}</Label>}
    <div style={{ ...row, justifyContent: 'center' }}>
      {device.platform === 'android' && <Button size="sm" disabled={!enabled} onClick={() => send.current?.('back')}>Back</Button>}
      <Button size="sm" disabled={!enabled} onClick={() => send.current?.('home')}>Home</Button>
      <Button size="sm" disabled={!enabled} onClick={() => send.current?.('recents')}>Apps</Button>
      <Button size="sm" disabled={!enabled} onClick={() => send.current?.('power')}>Power</Button>
    </div>
  </div>
}
