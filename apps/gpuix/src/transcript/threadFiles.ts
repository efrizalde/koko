import { getNav } from '../nav/store.ts'
import { imageSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { mkdir, readFile, rename, writeFile, access, open, stat, unlink } from 'node:fs/promises'
import { getState, machineOfThreadId, requireThreadClient, ownProjectId } from '../state.ts'
import { machineHub } from '../machines/index.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { copyFileRefusal, downloadsDir, openTarget, revealPath, writeClipboardFile } from '../platform/os.ts'
import { toast } from '../shell/toasts.tsx'
import { toastProblem } from '../problems/toast.ts'
import { canShowFileInExplorer, showFileInExplorer } from '../dock/explorerSelection.ts'

const referencePath = (file: string) => file.startsWith('file://') ? (imageSource(file)?.value ?? file).replace(/^\/([a-z]:[\\/])/i, '$1') : file
const fileThread = (id: string) => getState().threads.find(th => th.id === id) ?? (getState().open.thread?.id === id ? getState().open.thread : undefined) ?? getNav().children[id]

export const threadFilesAreLocal = (id: string) => activeEnvironment().local && !machineOfThreadId(id)
export function absoluteThreadFile(id: string, file: string, root: 'thread' | 'project' = 'thread'): string | null {
  file = referencePath(file)
  if (threadFilesAreLocal(id) && file.startsWith('~/')) file = path.join(homedir(), file.slice(2))
  const thread = fileThread(id)
  let cwd = thread?.cwd
  if (root === 'project' && thread) {
    const hub = machineHub(), machine = machineOfThreadId(id) ?? hub.localMachineId
    cwd = hub.view().projects.flatMap(p => p.instances).find(p => p.machineId === machine && p.project.id === ownProjectId(thread))?.project.path
      ?? getState().projects.find(p => p.id === thread.project_id)?.path ?? cwd
  }
  const p = /^[a-z]:[\\/]/i.test(cwd ?? file) ? path.win32 : path.posix
  return p.isAbsolute(file) ? file : cwd ? p.resolve(cwd, file) : null
}
/** Whether the current Koko Explorer root can list this file. Menus disable the item otherwise. */
export function canShowThreadFile(id: string, file: string) {
  const thread = fileThread(id), absolute = absoluteThreadFile(id, file)
  return !!thread && !!absolute && canShowFileInExplorer(id, thread.project_id, absolute)
}
export function showThreadFile(id: string, file: string) {
  const thread = fileThread(id)
  const absolute = absoluteThreadFile(id, file)
  if (thread && absolute) showFileInExplorer(id, thread.project_id, absolute)
  else toast('Open the conversation again, then try Show in Koko Explorer.')
}
const pending = new Map<string, Promise<string>>()
async function downloadFile(id: string, file: string): Promise<string> {
  const machine = machineOfThreadId(id), hub = machineHub()
  const name = machine ? hub.set.displayName(machine) : activeEnvironment().name
  const safe = (part: string) => part.replace(/[\\/]/g, '_').replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '_').replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i, '_$1')
  const parts = file.replace(/\\/g, '/').split('/').filter(part => part && part !== '.' && part !== '..').map(safe)
  const target = path.join(downloadsDir(), 'Koko', safe(name), ...parts)
  await mkdir(path.dirname(target), { recursive: true })
  let etag: string | undefined
  const identity = `${machine}:${id}:${file}`
  try { await access(target); const saved = JSON.parse(await readFile(target + '.koko-etag', 'utf8')); if (saved.identity === identity) etag = saved.etag } catch {}
  const response = await requireThreadClient(id).fetch(`/threads/${encodeURIComponent(id)}/file?path=${encodeURIComponent(file)}`, { headers: etag ? { 'If-None-Match': etag } : {} })
  if (response.status === 304) return target
  if (!response.ok || !response.body) throw Error('Unable to download the file. Check that the machine is connected and the file is allowed, then retry.')
  const notice = `download:${id}:${file}`
  const total = Number(response.headers.get('content-length'))
  const partial = `${target}.${randomUUID()}.koko-part`
  const output = await open(partial, 'wx')
  const reader = response.body.getReader()
  let bytes = 0, last = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      await output.writeFile(next.value); bytes += next.value.length
      if (Date.now() - last > 250 && bytes > 1024 * 1024) { last = Date.now(); toast(`Downloading ${path.basename(target)}…${total ? ` ${Math.round(bytes / total * 100)}%` : ''}`, { id: notice, duration: Infinity }) }
    }
    await output.close()
    await rename(partial, target)
    await writeFile(target + '.koko-etag', JSON.stringify({ identity, etag: response.headers.get('etag') ?? '' }))
    toast.dismiss(notice)
    toast(`Downloaded a copy from ${name}. Changes stay on this computer.`)
    return target
  } finally { await output.close().catch(() => {}); reader.releaseLock(); toast.dismiss(notice); await unlink(partial).catch(() => {}) }
}
export async function actOnThreadFile(id: string, file: string, action: 'open' | 'reveal' | 'copy') {
  try {
    file = referencePath(file)
    let target = absoluteThreadFile(id, file)
    if (!threadFilesAreLocal(id)) {
      const key = `${machineOfThreadId(id)}:${id}:${file}`
      let request = pending.get(key)
      if (!request) { request = downloadFile(id, file); pending.set(key, request); void request.finally(() => pending.delete(key)).catch(() => {}) }
      target = await request
    }
    if (!target) throw Error('Open the conversation again, then retry.')
    if (action === 'copy') {
      const info = await stat(target).catch(() => null)
      if (!info) throw Error('That file is not on this computer any more, so nothing was copied.')
      if (!info.isFile()) throw Error('Only a file can be copied this way, not a folder.')
      const refusal = copyFileRefusal(target)
      if (refusal) throw Error(refusal)
      await writeClipboardFile(target)
      toast.success('File copied', { description: `${path.basename(target)} pastes as a file now.` })
    } else if (action === 'open') await openTarget(target)
    else {
      try { await access(target) } catch (error) {
        if (threadFilesAreLocal(id) && (error as NodeJS.ErrnoException).code === 'ENOENT') { await openTarget(path.dirname(target)); return }
        throw error
      }
      await revealPath(target)
    }
  } catch (error) { toastProblem(error, { action: action === 'open' ? 'open the file' : action === 'copy' ? 'copy the file' : 'show the file' }) }
}
