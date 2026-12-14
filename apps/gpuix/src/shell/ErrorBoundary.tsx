// An error boundary per surface (`components/koko/ErrorBoundary.tsx`): a
// render error inside the sidebar, the page, the transcript or the composer
// shows a readable fallback in that place and leaves the rest of the window
// working. The fallback names the surface, shows the error and offers Reload,
// which remounts the surface's tree from scratch.
// A machine that is away (`OfflineError`) is not a crash: no "Something went wrong" card. The surface waits,
// shows a quiet "<machine> is offline" line if the wait lasts, and remounts by itself once that machine is live again.
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react'
import { logBoundaryError } from '../platform/boundaryLog.ts'
import { recordCrash } from './crash.ts'
import { onMachineLive } from '../machines/away.ts'
import { describe } from '../problems/describe.ts'

interface State {
  error: Error | null
  retrying: boolean
  /** Bumped by Reload: the children remount instead of re-rendering into the same bug. */
  attempt: number
  /** The error is a machine that is away: the surface waits for it instead of showing the card. */
  offline: boolean
  /** The wait lasted long enough to say so (a reconnect blip shows nothing). */
  offlineShown: boolean
}

const isOffline = (error: unknown): error is Error & { machineId?: string } =>
  !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'OfflineError'

export class ErrorBoundary extends Component<{ children: ReactNode; label?: string; compact?: boolean }, State> {
  /** Calls `onLive` once a machine is live again; tests replace it. */
  static watchMachine: (machineId: string | undefined, onLive: () => void, options: { waitForChange?: boolean }) => () => void =
    (machineId, onLive, options) => onMachineLive(machineId, onLive, options)
  /** How long an away machine leaves the surface empty before the offline line shows (a reconnect blip shows nothing). */
  static offlineLineDelayMs = 1000

  state: State = { error: null, retrying: false, attempt: 0, offline: false, offlineShown: false }

  private failures: number[] = []
  /** Remounts that followed an `OfflineError` for a machine already live: after two in 10 s, wait for its next change. */
  private offlineRemounts: number[] = []
  private retry: ReturnType<typeof setTimeout> | undefined
  private reveal: ReturnType<typeof setTimeout> | undefined
  private unwatch: (() => void) | undefined

  componentWillUnmount() { this.stopWaiting() }

  static getDerivedStateFromError(error: Error): Partial<State> {
    if (isOffline(error)) return { error, retrying: false, offline: true, offlineShown: false }
    return { error, retrying: true, offline: false, offlineShown: false }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isOffline(error)) { this.waitForMachine(error); return }
    const now = Date.now()
    this.failures = this.failures.filter(at => now - at < 10_000)
    const retried = this.failures.length < 2
    this.failures.push(now)
    console.error(`[error-boundary] ${this.props.label ?? 'view'}:`, error)
    logBoundaryError(this.props.label ?? 'view', error, info.componentStack ?? '', retried)
    // Defer the remount beyond this commit. A permanently broken child gets two retries,
    // then the ordinary reload card; no synchronous render loop or idle retry timer.
    if (retried) this.retry = setTimeout(() => this.setState(s => ({ error: null, retrying: false, attempt: s.attempt + 1 })), 0)
    else { this.setState({ retrying: false }); recordCrash(error) }
  }

  /** The machine is away: remount when it is live again. Not logged as a crash, and not counted against the two retries. */
  private waitForMachine(error: Error & { machineId?: string }) {
    console.warn(`[error-boundary] ${this.props.label ?? 'view'} waits for a machine that is not connected:`, error.message)
    this.stopWaiting()
    const now = Date.now()
    this.offlineRemounts = this.offlineRemounts.filter(at => now - at < 10_000)
    const waitForChange = this.offlineRemounts.length >= 2
    this.unwatch = ErrorBoundary.watchMachine(error.machineId, () => {
      this.offlineRemounts.push(Date.now())
      this.remount()
    }, { waitForChange })
    this.reveal = setTimeout(() => this.setState({ offlineShown: true }), ErrorBoundary.offlineLineDelayMs)
  }

  private stopWaiting() {
    clearTimeout(this.retry); clearTimeout(this.reveal)
    this.unwatch?.(); this.unwatch = undefined
  }

  private remount = () => {
    this.stopWaiting()
    this.setState(s => ({ error: null, retrying: false, offline: false, offlineShown: false, attempt: s.attempt + 1 }))
  }

  render() {
    if (!this.state.error) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>
    if (this.state.offline) return this.state.offlineShown ? <Offline label={this.props.label ?? 'this view'} error={this.state.error} compact={this.props.compact} onRetry={this.remount} /> : null
    if (this.state.retrying) return null
    return <Fallback label={this.props.label ?? 'this view'} error={this.state.error} compact={this.props.compact} onReload={() => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }))} />
  }
}

/** The quiet line for a surface whose machine is away, in `describeProblem`'s words ("SatyaMas is offline"). */
function Offline({ label, error, compact, onRetry }: { label: string; error: Error; compact?: boolean; onRetry: () => void }) {
  const view = describe(error, { action: `show ${label}` })
  return (
    <div testId="error-offline" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: compact ? 12 : 32 }}>
      <div style={{ width: '100%', maxWidth: 520 }}>
        <ProblemRow
          tone="neutral"
          icon="offline"
          title={view.title}
          body={view.body}
          primary={{ label: 'Try again', onClick: onRetry, testId: 'error-offline-retry' }}
          detail={errorMessage(error)}
          testId="error-offline-problem"
        />
      </div>
    </div>
  )
}

function Fallback({ label, error, compact, onReload }: { label: string; error: Error; compact?: boolean; onReload: () => void }) {
  const stack = error.stack?.split('\n').slice(1, 4).join('\n')
  // The message and stack are for whoever reports the bug: behind "Show details", never the headline.
  return (
    <div testId="error-fallback" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: compact ? 12 : 32 }}>
      <div style={{ width: '100%', maxWidth: 520 }}>
        <ProblemRow
          title={`Something went wrong in ${label}`}
          body="The rest of the window keeps working. Reload to try again."
          primary={{ label: 'Reload', onClick: onReload, testId: 'error-reload' }}
          detail={[errorMessage(error), !compact && stack].filter(Boolean).join('\n')}
          testId="error-problem"
        />
      </div>
    </div>
  )
}
