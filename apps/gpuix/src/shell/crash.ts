// The crash file: when the app's own (main) thread dies, or an error escapes every surface, a small record lands beside
// the app logs (`gpuix-crash.json` in the data folder, next to `gpuix-errors.log` and `daemon.log`). The next start
// consumes it exactly once and offers a report (`dialogs/CrashOffer.tsx`); nothing is sent anywhere until the person
// reviews the redacted draft in the ordinary report sheet and submits it themselves.
//
// The line this draws, deliberately: a worker thread's failure writes nothing and does not consume the slot, while a
// main-thread error the runtime safety net recovered from (`shell/errors.ts`) still records, so it can be reported on
// the next start even though the window kept working. The file itself is private (0600) and unredacted; redaction runs
// when the draft is composed, before the preview, never only before sending.
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import path from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { buildCrashReport } from '../../../../packages/koko-client/src/report.ts'
import { localDataDir } from '../environments/registry.ts'
import { osLabel, reportContext } from '../problems/report.ts'
import { writeAllowed } from './persist.ts'

export interface CrashRecord {
  at: string
  version?: string
  os: string
  arch: string
  message: string
  stack?: string
}

/** The crash file beside the app logs. One slot: a fresh crash replaces an unoffered older one. */
export const crashFilePath = (dir: string = localDataDir) => path.join(dir, 'gpuix-crash.json')

const STACK_LIMIT = 16_000

function appVersion(): string | undefined {
  if (process.env.KOKO_GPUIX_VERSION) return process.env.KOKO_GPUIX_VERSION
  try {
    const manifest = readFileSync(new URL('../../../../Cargo.toml', import.meta.url), 'utf8')
    return /\[workspace\.package\]\s*\nversion\s*=\s*"([^"]+)"/.exec(manifest)?.[1]
  } catch { return undefined }
}

export interface RecordCrashOptions {
  file?: string
  /** Defaults to this thread being the app's own; a worker's failure is not the app crashing. */
  mainThread?: boolean
  version?: string
  os?: string
  arch?: string
  now?: Date
}

/** Write the crash file for `thrown`, synchronously: the process may be on its way out. `false` when nothing was written. */
export function recordCrash(thrown: unknown, options: RecordCrashOptions = {}): boolean {
  if (!(options.mainThread ?? isMainThread)) return false
  const file = options.file ?? crashFilePath()
  if (!writeAllowed(file)) return false
  const error = thrown instanceof Error ? thrown : new Error(errorMessage(thrown))
  const record: CrashRecord = {
    at: (options.now ?? new Date()).toISOString(),
    version: options.version ?? appVersion(),
    os: options.os ?? osLabel(process.platform, release()),
    arch: options.arch ?? process.arch,
    message: errorMessage(error),
    stack: error.stack?.slice(0, STACK_LIMIT),
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch { return false }
}

/**
 * Take the crash file, consuming it: the rename claims it for this process (another window starting at the same moment
 * finds nothing), and the claimed copy is deleted before anything is shown. Dismissing, quitting, or crashing again
 * therefore never re-offers the same crash; a fresh crash writes a fresh file and is offered again.
 */
export function takeCrash(file: string = crashFilePath()): CrashRecord | null {
  if (!writeAllowed(file)) return null
  const claimed = `${file}.consuming.${process.pid}`
  try { renameSync(file, claimed) } catch { return null }
  try {
    const parsed = JSON.parse(readFileSync(claimed, 'utf8')) as Partial<CrashRecord>
    if (typeof parsed.message !== 'string' || !parsed.message) return null
    return {
      at: typeof parsed.at === 'string' ? parsed.at : '',
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      os: typeof parsed.os === 'string' ? parsed.os : '',
      arch: typeof parsed.arch === 'string' ? parsed.arch : '',
      message: parsed.message,
      stack: typeof parsed.stack === 'string' ? parsed.stack : undefined,
    }
  } catch { return null } finally { rmSync(claimed, { force: true }) }
}

/** The crash file as the report's attachment text. Redaction happens in `buildCrashReport`, before the preview. */
export function crashText(record: CrashRecord): string {
  return [
    record.version && `Koko ${record.version}`,
    [record.os, record.arch].filter(Boolean).join(' '),
    record.at && `At ${record.at}`,
    record.message,
    record.stack && record.stack !== record.message ? record.stack : '',
  ].filter(Boolean).join('\n')
}

const LOG_TAIL_BYTES = 32 * 1024

function tailOfFile(file: string, maxBytes: number): string {
  let fd: number | undefined
  try {
    const size = statSync(file).size
    if (size === 0) return ''
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    fd = openSync(file, 'r')
    readSync(fd, buffer, 0, buffer.length, start)
    const text = buffer.toString('utf8')
    // A cut in the middle of a line (or a character) drops that first partial line.
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text
  } catch { return '' } finally { if (fd !== undefined) closeSync(fd) }
}

/** The app log's last lines: the desktop's own error log, or the daemon's when the desktop wrote none. */
export function appLogTail(dir: string = localDataDir, maxBytes: number = LOG_TAIL_BYTES): string {
  return tailOfFile(path.join(dir, 'gpuix-errors.log'), maxBytes).trim() || tailOfFile(path.join(dir, 'daemon.log'), maxBytes).trim()
}

/**
 * Consume any crash file and offer the report. The draft is composed and redacted before the offer is shown, so the
 * preview in the report sheet is exactly the text submitting or copying would carry. `false` when there was no crash.
 */
export async function offerCrashReport(dir: string = localDataDir): Promise<boolean> {
  const record = takeCrash(crashFilePath(dir))
  if (!record) return false
  // A recovered error can survive until an update. Do not present the previous
  // build's record as a failed launch of this one.
  const version = appVersion()
  if (record.version && version && record.version !== version) return false
  const context = await reportContext()
  const draft = buildCrashReport(
    { crash: crashText(record), log: appLogTail(dir), titleHint: record.message },
    { ...context.environment, app: context.environment.app ?? record.version },
    context.names,
  )
  const { showDialog } = await import('../dialogs/store.ts')
  showDialog({ kind: 'crash', draft })
  return true
}

/** The runtime safety net's marker (`shell/errors.ts`): while it is installed, it records recovered exceptions itself. */
const SAFETY_NET_KEY = '__gpuixRuntimeErrorHandlers'

let installed = false

/**
 * Record a fatal main-thread failure before the process goes. Installed early in `main.tsx`, before the safety net:
 * while no net is up, an uncaught exception or rejection is the app crashing, so the file is written and the process
 * exits as it would have without this handler. Once the net is up it recovers and records instead (`shell/errors.ts`),
 * and `KOKO_STRICT_ERRORS=1` keeps GPUIX's error screen, with the file still written for the next start.
 */
export function installCrashRecorder(options: { file?: string; exit?: (code: number) => void } = {}) {
  if (installed || !isMainThread) return
  installed = true
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const fatal = (thrown: unknown) => {
    if (Reflect.get(globalThis, SAFETY_NET_KEY)) return
    recordCrash(thrown, { file: options.file })
    if (process.env.KOKO_STRICT_ERRORS === '1') return
    console.error('[koko] fatal error, crash file written for the next start:', thrown instanceof Error ? thrown.stack ?? thrown.message : thrown)
    exit(1)
  }
  process.on('uncaughtException', fatal)
  process.on('unhandledRejection', fatal)
}
