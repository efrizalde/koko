export interface Hub { base: string; token: string }
export interface Device { id: string; name: string; platform: 'ios' | 'android'; version: string; booted: boolean; physical: boolean }

export function deviceHub(address: string, token: string): Hub {
  const url = new URL(address.trim())
  if (url.username || url.password || url.search || url.hash) throw new Error('Enter the hub address without credentials or a query. Paste the token separately.')
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('Use HTTPS for a remote hub, or forward its port to localhost.')
  if (!local && !token.trim()) throw new Error('Paste a session token for the remote hub.')
  return { base: url.href.replace(/\/$/, ''), token: token.trim() }
}
const headers = (hub: Hub): Record<string, string> => hub.token ? { Authorization: `Bearer ${hub.token}` } : {}
const vendor = (device: Device) => device.platform === 'ios' ? '/vendor/serve-sim' : '/vendor/serve-emu'
async function request(hub: Hub, path: string, signal: AbortSignal, body?: object | null) {
  const response = await fetch(hub.base + path, { signal, redirect: 'error', headers: { ...headers(hub), ...(body && { 'Content-Type': 'application/json' }) },
    method: body === undefined ? 'GET' : 'POST', body: body ? JSON.stringify(body) : undefined })
  if (response.status === 401 || response.status === 403) throw new Error('The hub rejected this connection. Paste its current session token.')
  if (!response.ok) throw new Error(`Device Hub returned HTTP ${response.status}.`)
  return response
}
export async function devices(hub: Hub, signal: AbortSignal) {
  const response = await request(hub, '/api/devices', AbortSignal.any([signal, AbortSignal.timeout(15000)]))
  const list = await response.json() as { simulators: Device[]; emulators: Device[]; errors?: { message: string }[] }
  if (!Array.isArray(list.simulators) || !Array.isArray(list.emulators)) throw new Error('This address did not return an Expo Device Hub device list.')
  const rows = [...list.simulators, ...list.emulators].filter(d => d && typeof d.id === 'string' && !!d.id && typeof d.name === 'string' && (d.platform === 'ios' || d.platform === 'android'))
  return { rows, warnings: list.errors?.map(error => error.message).join('\n') }
}
export async function startDevice(hub: Hub, device: Device, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)])
  let id = device.id
  if (!device.booted) {
    const reply = await request(hub, '/api/devices/boot', deadline, { id, name: device.name, platform: device.platform })
    const result = await reply.json() as { ok: boolean; serial?: string; id?: string; error?: string }
    if (!result.ok) throw new Error(result.error || 'The device could not start.')
    id = result.serial || result.id || id
  }
  if (device.platform === 'ios') await request(hub, `${vendor(device)}/grid/api/start`, deadline, { udid: id })
  return { ...device, id, booted: true }
}
export async function screenshot(hub: Hub, device: Device, signal: AbortSignal) {
  const response = await request(hub, `${vendor(device)}/api/screenshot?device=${encodeURIComponent(device.id)}`, AbortSignal.any([signal, AbortSignal.timeout(15000)]), null)
  const data = Buffer.from(await response.arrayBuffer())
  const ext = data[0] === 0xff && data[1] === 0xd8 ? 'jpg' : data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png' : null
  if (!ext) throw new Error('The hub did not return a screenshot.')
  return { data, ext }
}

export type Touch = { type: 'begin' | 'move' | 'end'; x: number; y: number }
export type Input = Touch | 'home' | 'back' | 'recents' | 'power'
export function inputPacket(platform: Device['platform'], input: Input) {
  if (platform === 'android') return JSON.stringify(typeof input === 'string' ? { type: input } : {
    type: 'touch', action: input.type === 'begin' ? 'down' : input.type === 'end' ? 'up' : 'move', x: input.x, y: input.y,
  })
  const button = typeof input === 'string'
  const body = button ? { button: input === 'recents' ? 'app_switcher' : input === 'power' ? 'lock' : input } : input
  return Buffer.from(String.fromCharCode(button ? 4 : 3) + JSON.stringify(body))
}

/** Multipart iOS stream and Android decoder output can split either JPEG marker at a chunk boundary. */
export function jpegReader(frame: (data: Buffer) => void) {
  let buffer = Buffer.alloc(128 * 1024), length = 0, start = -1
  const soi = Buffer.from([255, 216]), eoi = Buffer.from([255, 217])
  return (chunk: Uint8Array) => {
    const next = length + chunk.byteLength
    if (next > 16 * 1024 * 1024) throw new Error('Invalid device video stream.')
    if (next > buffer.length) {
      const larger = Buffer.allocUnsafe(Math.max(next, buffer.length * 2))
      buffer.copy(larger, 0, 0, length); buffer = larger
    }
    buffer.set(chunk, length)
    let from = Math.max(0, length - 1)
    length = next
    const bytes = buffer.subarray(0, length)
    for (;;) {
      if (start < 0) start = bytes.indexOf(soi, from)
      if (start < 0) { buffer[0] = bytes[length - 1]!; length = 1; return }
      const end = bytes.indexOf(eoi, Math.max(start + 2, from))
      if (end < 0) {
        if (start > 0) { buffer.copyWithin(0, start, length); length -= start; start = 0 }
        return
      }
      frame(bytes.subarray(start, end + 2))
      start = -1; from = end + 2
      if (from === length) { length = 0; return }
    }
  }
}

export function streamDevice(hub: Hub, device: Device, frame: (jpeg: Buffer) => void, ready: (enabled: boolean) => void, failed: (message: string) => void) {
  const ios = device.platform === 'ios', id = encodeURIComponent(device.id), prefix = vendor(device)
  const controller = new AbortController()
  const { signal } = controller
  const decode = jpegReader(data => { clearTimeout(timeout); frame(data) })
  let socket: WebSocket | undefined, decoder: Bun.Subprocess<'pipe', 'pipe', 'ignore'> | undefined
  const stop = () => {
    clearTimeout(timeout); controller.abort(); socket?.close(); decoder?.kill()
  }
  const fail = (error: unknown) => {
    if (signal.aborted) return
    stop(); failed(error instanceof Error ? error.message : 'Device stream disconnected.')
  }
  const timeout = setTimeout(() => fail(new Error('No video arrived. Check that the device finished starting, then reconnect.')), 30000)
  async function start() {
    const response = ios ? await request(hub, `${prefix}/helper/${id}/stream.mjpeg`, signal) : null
    if (signal.aborted) return
    if (!ios) {
      decoder = androidDecoder()
      void consume(decoder.stdout).catch(fail)
    }
    const path = ios ? `/helper/ws?device=${id}` : `/ws?device=${id}`
    const ws = new WebSocket(hub.base.replace(/^http/, 'ws') + prefix + path, { headers: headers(hub) } as never)
    socket = ws; ws.binaryType = 'arraybuffer'
    ws.onopen = () => { if (!ios && !signal.aborted) ready(true) }
    ws.onerror = ws.onclose = () => fail(new Error('Device connection closed. Check the hub and reconnect.'))
    ws.onmessage = event => {
      if (signal.aborted || !(event.data instanceof ArrayBuffer)) return
      const bytes = new Uint8Array(event.data)
      if (ios) { if (bytes[0] === 0x83) ready(true); return }
      try {
        const result = decoder!.stdin.write(bytes)
        if (typeof result === 'number' && result < bytes.length) throw new Error('The video decoder could not keep up.')
        const pending = decoder!.stdin.flush()
        if (typeof pending !== 'number') void pending.catch(fail)
      } catch (error) { fail(error) }
    }
    if (response?.body) await consume(response.body)
  }
  async function consume(source: ReadableStream<Uint8Array>) {
    for await (const chunk of source) { if (signal.aborted) return; decode(chunk) }
    if (!signal.aborted) throw new Error('Device video ended. Reconnect to resume.')
  }
  void start().catch(fail)
  return { stop, send(input: Input) { if (socket?.readyState === WebSocket.OPEN) socket.send(inputPacket(device.platform, input)) } }
}

function androidDecoder() {
  if (!Bun.which('ffmpeg')) throw new Error('Install ffmpeg to view Android video, then reconnect.')
  return Bun.spawn(['ffmpeg', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-threads', '1', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-f', 'h264', '-i', 'pipe:0', '-an', '-vf', 'scale=720:-2:force_original_aspect_ratio=decrease', '-q:v', '4', '-f', 'mjpeg', 'pipe:1'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
}
