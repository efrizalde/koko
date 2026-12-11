// The real app on a scratch daemon with the seeded thread selected, for `visual-send-check.ts`. The embedded web
// view stays on (no `KOKO_GPUIX_NO_WEBVIEW`): the check needs the visual's live document.
import '../src/main.tsx'
import { getState, selectThread } from '../src/state.ts'
import { webHost } from '../src/native/webview.ts'
const thread = process.env.KOKO_GPUIX_THREAD!
if (!process.env.KOKO_DATA_DIR?.includes('gpuix-scratch')) throw Error('Requires a scratch daemon')
if (!webHost.available) throw Error('The embedded web view is unavailable: the visual cannot go live')
const deadline = Date.now() + 20000
while (!getState().listsLoaded || getState().status !== 'open') { if (Date.now() > deadline) throw Error('Connection timed out'); await Bun.sleep(30) }
await selectThread(thread)
