// The explicit machine clipboard in the app (U2): "Send clipboard to…" and "Paste from…". Both calls go to this machine's daemon,
// which relays to the other machine. Wording and limits are in `machineUtilities.ts`.
import { clipboardSentNotice, clipboardTooLarge, formatBytes, type SendTarget } from '../../../../packages/koko-client/src/machineUtilities.ts'
import type { MachineId } from '../../../../packages/koko-client/src/types.ts'
import { MAX_CLIPBOARD_BYTES } from '../../../../packages/koko-client/src/types.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient } from '../state.ts'
import { readClipboardText } from '../transcript/store.ts'

/** Put this machine's clipboard text on `target`. Says the result in a toast. */
export async function sendClipboardTo(target: SendTarget): Promise<void> {
  const client = getClient()
  if (!client) return void toast.error('Unable to send the clipboard', { description: 'Not connected to kokod. Reconnect, then try again.' })
  try {
    const text = await readClipboardText()
    if (!text) return void toast.info('Nothing to send', { description: 'The clipboard has no text. Copy some text first.' })
    if (clipboardTooLarge(text)) return void toast.error('The clipboard is too big to send', { description: `Text can be up to ${formatBytes(MAX_CLIPBOARD_BYTES)}. Copy less, or send a file instead.` })
    const notice = clipboardSentNotice(target.name, await client.call('clipboard.set', { machine: target.machineId, text }))
    toast.success(notice.title, { description: notice.description })
  } catch (error) {
    toastProblem(error, { action: `send the clipboard to ${target.name}`, machine: target.name })
  }
}

/** The text on `source`'s clipboard, or null after a toast says why not. `suppressNotices` holds the toast back when the paste was dropped while the read was pending. */
export async function readClipboardFrom(source: SendTarget, suppressNotices?: () => boolean): Promise<string | null> {
  const client = getClient()
  if (!client) { if (!suppressNotices?.()) toast.error('Unable to paste', { description: 'Not connected to kokod. Reconnect, then try again.' }); return null }
  try {
    const { text } = await client.call('clipboard.get', { machine: source.machineId })
    if (!text) { if (!suppressNotices?.()) toast.info(`${source.name} has nothing to paste`, { description: 'Its clipboard has no text.' }); return null }
    return text
  } catch (error) {
    if (!suppressNotices?.()) toastProblem(error, { action: `paste from ${source.name}`, machine: source.name })
    return null
  }
}

/** Whether this machine shares the clipboard automatically (the daemon's own answer). */
export async function readClipboardAuto(): Promise<boolean> {
  const client = getClient()
  return client ? (await client.call('clipboard.status', {})).auto : false
}

/** Turn "Share clipboard automatically" on or off for this machine (capability `clipboard_auto`). */
export async function setClipboardAuto(machineId: MachineId, allowed: boolean): Promise<void> {
  const client = getClient()
  if (!client) throw new Error('Not connected to kokod')
  await client.call('network.allow.set', { machine_id: machineId, capability: 'clipboard_auto', allowed })
}
