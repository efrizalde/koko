// Keep shared recovery actions and add provider guidance for plain review errors.
import { ghProblem } from '../../../../packages/koko-client/src/prReview.ts'
import { githubRepo, reviewRepo } from './tabTargets.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import type { Problem } from '../../../../packages/koko-client/src/types.ts'

// Older daemons defaulted to gh even for non-GitHub repositories. Only offer
// GitHub-specific recovery when the project's remote confirms that provider.
export function reviewProblem(error: unknown, remote?: string | null): Problem {
  const problem = ghProblem(error)
  if ((problem.subject === 'gh' || problem.subject === 'gh_rate_limit' || problem.subject === 'github_remote') && !githubRepo(remote)) {
    return { kind: 'internal', retryable: true, detail: problem.detail }
  }
  return problem
}

// Only use the validated host in visible copy. Remotes can contain credentials,
// and API errors can include arbitrary response text after the daemon's message.
function reviewHost(remote?: string | null): string | undefined {
  if (githubRepo(remote)) return 'GitHub'
  const host = reviewRepo(remote)?.split('/')[0]
  if (host === 'gitlab.com') return 'GitLab'
  if (host === 'bitbucket.org') return 'Bitbucket Cloud'
  return host
}

// GitLab and Bitbucket currently send plain errors. Match the daemon's own
// messages, and keep the original diagnostics behind Show details.
export function reviewGuidance(detail: string, host?: string): string | undefined {
  if (detail.startsWith("This project's machine is offline.")) return 'The project machine is offline. Try again when it reconnects.'
  if (detail.startsWith('Unknown Git host ')) {
    return 'Koko doesn’t recognize ' + (host ?? 'this Git host') + '. For self-hosted GitLab, register the host in Git. Show details for the command.'
  }
  if (detail.startsWith('Unsupported Git remote.')) return 'Check that the Git remote points to a supported repository and uses HTTPS or SSH.'
  // The project may have changed remotes since the request began.
  if (detail.startsWith('GitLab ') && (host === 'GitHub' || host === 'Bitbucket Cloud')) return
  if (detail.startsWith('Bitbucket ') && host && host !== 'Bitbucket Cloud') return
  if (detail.startsWith('GitLab ')) {
    const target = host && host !== 'GitLab' ? 'GitLab on ' + host : 'GitLab'
    if (detail.startsWith('GitLab authentication is unavailable')) return 'Koko couldn’t get credentials for ' + target + '. Check that glab is installed and signed in on the project machine.'
    if (detail.startsWith('GitLab authentication was rejected')) return target + ' rejected the credentials. Sign in again with glab on the project machine.'
    if (detail.startsWith('GitLab refused this operation')) return target + ' denied access. Check the permissions of the account signed in with glab.'
    if (detail.startsWith('GitLab could not find this project')) return 'Check the project URL and make sure your account can open it on ' + target + '.'
    if (detail.startsWith('GitLab rate-limited')) return target + ' has temporarily limited requests. Wait a few minutes and try again.'
  }
  if (detail.startsWith('Bitbucket pipelines need credentials')) return 'Configure BITBUCKET_EMAIL and BITBUCKET_API_TOKEN or BITBUCKET_ACCESS_TOKEN on the project machine.'
  if (detail.startsWith('Bitbucket rate limit reached')) return 'Bitbucket has temporarily limited requests. Wait a few minutes and try again.'
  if (detail.startsWith('Bitbucket API tokens require')) return 'Set BITBUCKET_EMAIL for the Bitbucket API token on the project machine.'
  if (detail.startsWith('Bitbucket could not access this resource')) return 'Check that the Bitbucket token on the project machine has access to this repository.'
  if (detail.startsWith('Bitbucket response too large.')) return 'This response is too large to display. Open the repository in Bitbucket to continue.'
  if (/HTTP 429|API rate limit exceeded/i.test(detail)) {
    return 'Too many requests to ' + (host ?? 'the Git provider') + '. Wait before trying again.'
  }
  if (/no such host|timed out|connection refused|Bitbucket request failed|Bitbucket response interrupted|request GitLab API/i.test(detail)) {
    return 'Check the network connection on the project machine and make sure it can reach ' + (host ?? 'the Git host') + '.'
  }
  if (/\bHTTP 5\d\d\b/i.test(detail)) return (host ?? 'The Git provider') + ' returned a server error. Try again in a few minutes.'
}

export interface ProblemCopy {
  title: string
  body: string
  /** The action that fixes it: `install_tool` / `sign_in` with their gh params, or none. */
  action: 'install-gh' | 'sign-in-gh' | null
  primaryLabel?: string
  /** The re-check button's label. */
  retryLabel: string
}

/**
 * `noun`: what the surface shows, e.g. "pull requests", "workflow runs", "this pull request". The technical text stays
 * behind Details (the problem's `detail`), so only the problem itself is described.
 */
export function problemCopy(problem: Problem, noun: string, remote?: string | null): ProblemCopy {
  const view = describeProblem({ message: '', data: { problem } }, { action: `load ${noun}`, goal: `see ${noun}` })
  const gh = view.subject === 'gh'
  const action = gh && view.action?.id === 'install_tool' ? 'install-gh' : gh && view.action?.id === 'sign_in' ? 'sign-in-gh' : null
  const retry = [view.action, view.secondary].find(a => a?.id === 'retry')
  let body = view.body
  if (problem.kind === 'internal') {
    const host = reviewHost(remote)
    body = reviewGuidance(problem.detail ?? '', host) ?? (host
      ? 'Open the repository on ' + host + ' to check your access. If it opens, check the credentials on the project machine.'
      : 'Check the Git remote and repository access on the project machine. Show details for the original error.')
  }
  return { title: view.title, body, action, ...(action ? { primaryLabel: view.action!.label } : {}), retryLabel: retry?.label ?? 'Try again' }
}

export { partialCopy } from './partialCopy.ts'
