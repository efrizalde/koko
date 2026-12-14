import { recordCrash } from './crash.ts'
import { toast } from './toasts.tsx'

// GPUIX answers every uncaught throw and unhandled rejection by replacing the whole window with its "Uncaught runtime
// errors" screen. For a throw from a timer or a promise (a caret restore, an RPC nobody awaited) the React tree is intact,
// so that turns one failed side effect into a lost window. Here those are logged with their stack and shown as an error
// toast instead, and the window keeps working. Render errors are left alone: React unmounts the tree on them, so GPUIX's
// screen (with its Reload button) is the right answer there. A throw inside native event dispatch or the frame loop leaves
// the tree intact too (a waited UI-thread call that timed out behind a modal OS dialog was one), so the patched
// `@gpuix/react` offers it to `__gpuixNativeErrorHandler` first: logged, shown as a problem toast with Report a problem.
// `KOKO_STRICT_ERRORS=1` keeps GPUIX's screen for these too; fixtures and checks never install this net.

/** GPUIX installs its own handlers only when this key is empty (`installRuntimeErrorHandlers` in @gpuix/react). */
const HANDLERS_KEY = '__gpuixRuntimeErrorHandlers'
const TOAST_INTERVAL_MS = 10_000

let lastToast = 0

type Notify = (title: string, description: string) => void
const toastError: Notify = (title, description) => { toast.error(title, { id: 'runtime-error', description }) }

function report(kind: 'exception' | 'rejection', thrown: unknown, notify: Notify) {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown))
  // A call on a machine that is not connected (`OfflineError`) is not a crash: the thread or row that made it already
  // says the machine is offline, so a second "Something went wrong" toast only alarms (ADE-124).
  if (error.name === 'OfflineError') {
    console.warn(`[koko] ${kind} from a machine that is not connected:`, error.message)
    return
  }
  console.error(`[koko] uncaught ${kind} (window kept):`, error.stack ?? error.message)
  // Recovered, but still recorded: the next start offers a report with this evidence (`shell/crash.ts`). A rejection
  // the window survived is not recorded; only an escaping exception is.
  if (kind === 'exception') recordCrash(error)
  const now = Date.now()
  if (now - lastToast < TOAST_INTERVAL_MS) return
  lastToast = now
  try {
    notify('Something went wrong', 'Koko kept running. If this repeats, restart the app.')
  } catch (failure) { console.error('[koko] could not show the error toast:', failure) }
}

/** The `@gpuix/react` patch (`patches/@gpuix__react@0.11.0.patch`) calls this for an error from native dispatch; `true` means handled. */
const NATIVE_HANDLER_KEY = '__gpuixNativeErrorHandler'

const toastNativeError = (error: Error) => {
  void (async () => {
    const [{ describe }, { problemProps }, { reportProblem }] = await Promise.all([import('../problems/describe.ts'), import('../problems/props.ts'), import('../problems/report.ts')])
    const view = describe(error, { action: 'finish that' })
    const props = problemProps(view)
    toast.problem(view.title, { id: 'runtime-error', tone: props.tone, icon: props.icon, description: view.body, action: { label: 'Report a problem', onClick: () => { void reportProblem(view).catch(() => {}) } } })
  })().catch((failure) => console.error('[koko] could not show the error toast:', failure))
}

/** Log an error that came out of native event dispatch and tell the person; the window keeps working. */
export function handleNativeError(thrown: unknown, notify: (error: Error) => void = toastNativeError): true {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown))
  console.error('[koko] uncaught native event error (window kept):', error.stack ?? error.message)
  recordCrash(error)
  const now = Date.now()
  if (now - lastToast >= TOAST_INTERVAL_MS) {
    lastToast = now
    try { notify(error) } catch (failure) { console.error('[koko] could not show the error toast:', failure) }
  }
  return true
}

export function installRuntimeSafetyNet(notify: Notify = toastError, notifyNative?: (error: Error) => void) {
  if (process.env.KOKO_STRICT_ERRORS === '1' || Reflect.get(globalThis, HANDLERS_KEY)) return
  Reflect.set(globalThis, NATIVE_HANDLER_KEY, (error: unknown) => handleNativeError(error, notifyNative))
  const handlers = {
    uncaughtException: (error: unknown) => report('exception', error, notify),
    unhandledRejection: (reason: unknown) => report('rejection', reason, notify),
  }
  process.on('uncaughtException', handlers.uncaughtException)
  process.on('unhandledRejection', handlers.unhandledRejection)
  Reflect.set(globalThis, HANDLERS_KEY, handlers)
}
