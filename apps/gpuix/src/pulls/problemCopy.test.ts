import { describe, expect, test } from 'bun:test'
import { RpcCallError } from '../../../../packages/koko-client/src/client.ts'
import { ghProblem } from '../../../../packages/koko-client/src/prReview.ts'
import { GH_SIGN_IN, ghInstallCommand } from './ghSetup.ts'
import { partialCopy, problemCopy, reviewGuidance, reviewProblem } from './problemCopy.ts'

const daemonError = (message: string, problem: object) => new RpcCallError({ code: -32003, message, data: { problem } })

describe('problem copy', () => {
  test('a missing gh says why, offers the install and never shows the raw error', () => {
    const copy = problemCopy(ghProblem(daemonError('The GitHub CLI (gh) isn’t installed.', { kind: 'tool_missing', subject: 'gh', detail: 'run gh: program not found' })), 'pull requests')
    expect(copy.title).toBe('Install GitHub CLI to see pull requests')
    expect(copy.body).toContain('your own GitHub sign-in')
    expect([copy.action, copy.primaryLabel, copy.retryLabel]).toEqual(['install-gh', 'Install GitHub CLI', 'Check again'])
    expect(`${copy.title} ${copy.body}`).not.toContain('RpcCallError')
  })

  test('the old daemon’s bare "run gh" reads the same way', () => {
    expect(problemCopy(ghProblem(new RpcCallError({ code: -32602, message: 'run gh' })), 'pull requests').action).toBe('install-gh')
  })

  test('signed out offers the sign-in', () => {
    const copy = problemCopy(ghProblem(daemonError('gh isn’t signed in.', { kind: 'signed_out', subject: 'gh' })), 'workflow runs')
    expect([copy.title, copy.action, copy.primaryLabel]).toEqual(['Sign in to GitHub to see workflow runs', 'sign-in-gh', 'Sign in to GitHub'])
  })

  test('a 404 names the account it was answered for and offers the sign-in', () => {
    const hint = 'GitHub couldn’t find this for the account `work-account`. GitHub answers the same way for a private repository that account can’t see, so check the signed-in account or ask for access.'
    const copy = problemCopy(
      ghProblem(daemonError('GitHub couldn’t find this', { kind: 'not_found', subject: 'gh', hint, action: { id: 'sign_in', label: 'Sign in to GitHub', params: { provider: 'gh' } }, detail: 'gh pr list: HTTP 404: Not Found' })),
      'pull requests',
    )
    expect(copy.title).toBe('GitHub couldn’t find this')
    expect(copy.body).toContain('`work-account`')
    expect(copy.body).toContain('private repository')
    expect([copy.action, copy.primaryLabel, copy.retryLabel]).toEqual(['sign-in-gh', 'Sign in to GitHub', 'Check again'])
  })

  test('a 404 with no account read stays generic', () => {
    const copy = problemCopy(ghProblem(daemonError('GitHub couldn’t find this', { kind: 'not_found', subject: 'gh', detail: 'gh pr list: HTTP 404: Not Found' })), 'pull requests')
    expect(copy).toMatchObject({ title: 'GitHub couldn’t find this', action: null, retryLabel: 'Try again' })
    expect(copy.body).toContain('signed-in account can see the repository')
    expect(copy.body).not.toContain('`')
  })

  test('a rate limit reads as a rate limit, not permission or signed out', () => {
    const hint = 'Wait until 2026-12-20T23:00:00Z for the limit to reset, then check again.'
    const limited = ghProblem(daemonError('GitHub rate limit reached.', {
      kind: 'permission', subject: 'gh_rate_limit', title: 'GitHub rate limit reached', hint,
      action: { id: 'retry', label: 'Check again', params: { retry_at_ms: 1797706800000 } },
      detail: 'gh pr list: HTTP 403: API rate limit exceeded for user ID 7',
    }))
    expect(problemCopy(limited, 'pull requests')).toMatchObject({ title: 'GitHub rate limit reached', body: hint, action: null, retryLabel: 'Check again' })
    // Older daemons send only text: both misread shapes still land here.
    for (const text of [
      'gh pr list: HTTP 403: API rate limit exceeded for user ID 7',
      'gh api x: You have exceeded a secondary rate limit. Please wait a few minutes, or run gh auth login.',
    ]) {
      const copy = problemCopy(ghProblem(new Error(text)), 'pull requests')
      expect(copy).toMatchObject({ title: 'GitHub rate limit reached', action: null, retryLabel: 'Check again' })
      expect(copy.body).toContain('Wait')
    }
    // A real permission or sign-in failure keeps its own guidance.
    expect(problemCopy(ghProblem(new Error('gh pr view 3: HTTP 403: Resource not accessible')), 'pull requests').title).toBe('GitHub refused access')
    expect(problemCopy(ghProblem(new Error('gh pr list: please run: gh auth login')), 'pull requests').action).toBe('sign-in-gh')
  })

  test('other cases say what to do next and keep the detail for the disclosure', () => {
    const forbidden = ghProblem(daemonError('GitHub refused this', { kind: 'permission', subject: 'gh', detail: 'HTTP 403: Resource not accessible' }))
    expect(problemCopy(forbidden, 'this pull request')).toMatchObject({ title: 'GitHub refused access', action: null, retryLabel: 'Try again' })
    expect(forbidden.detail).toBe('HTTP 403: Resource not accessible')
    expect(problemCopy({ kind: 'not_found', subject: 'github_remote' }, 'pull requests').title).toBe('This project isn’t on GitHub')
    const other = ghProblem(new Error('gh pr list: boom'))
    expect(problemCopy(other, 'pull requests')).toMatchObject({ title: "Couldn't load pull requests", action: null })
    expect(other.detail).toBe('gh pr list: boom')
    // A case this client has no words for (a tool it doesn't know) uses the daemon's fallback words.
    expect(problemCopy({ kind: 'tool_missing', title: 'Install the helper', hint: 'Koko needs a helper. Install it, then try again.' }, 'pull requests')).toMatchObject({ title: 'Install the helper', body: 'Koko needs a helper. Install it, then try again.' })
  })
})

describe('gh setup commands', () => {
  test('winget on Windows, Homebrew only where it exists, else the install guide', () => {
    expect(ghInstallCommand('win32')).toBe('winget install --id GitHub.cli -e')
    expect(ghInstallCommand('darwin', p => p === '/opt/homebrew/bin/brew')).toBe('brew install gh')
    expect(ghInstallCommand('darwin', () => false)).toBeNull()
    expect(ghInstallCommand('linux', () => true)).toBeNull()
    expect(GH_SIGN_IN.startsWith('gh auth login -h github.com --web')).toBe(true)
  })
})

describe('partial pull request lists', () => {
  test('names the projects that did not list and says the rest are shown', () => {
    expect(partialCopy(['koko / app', 'docs'], true)).toEqual({ title: 'Some pull requests didn’t load', body: 'Couldn’t read koko / app, docs. The rest are listed below.' })
  })
  test('nothing listed: says to try again, and caps the names', () => {
    expect(partialCopy(['a', 'b', 'c', 'd', 'e'], false)).toEqual({ title: 'Pull requests didn’t load', body: 'Couldn’t read a, b, c and 2 more. Try again in a moment.' })
  })
})

test('only a confirmed GitHub remote gets gh setup, even with a stale typed error', () => {
  const missing = daemonError('run gh', { kind: 'tool_missing', subject: 'gh' })
  const auth = daemonError('gh auth login', { kind: 'signed_out', subject: 'gh' })
  for (const remote of [undefined, null, '', 'gitlab.com/acme/app', 'code.example.org/team/sub/app', 'bitbucket.org/acme/app', 'github.com.example.org/acme/app']) {
    for (const error of [missing, auth, 'run gh', 'gh auth login', 'HTTP 401', 'program not found']) {
      const copy = problemCopy(reviewProblem(error, remote), 'pull requests')
      expect(copy.action).toBeNull()
      expect(copy.title + copy.body).not.toMatch(/GitHub|\bgh\b/i)
    }
  }
  expect(problemCopy(reviewProblem(auth, 'github.com/acme/app'), 'pull requests').action).toBe('sign-in-gh')
  expect(problemCopy(reviewProblem(missing, 'git@github.com:acme/app.git'), 'pull requests').action).toBe('install-gh')
})

describe('review provider guidance', () => {
  const copy = (message: string, remote?: string) => problemCopy(reviewProblem(new Error(message), remote), 'pull requests', remote)

  test('only the remote host is visible and stale setup advice stays hidden', () => {
    const remote = 'https://user:secret@code.example.org:8443/team/sub/app.git'
    const view = copy('run gh', remote)
    expect(view.body).toContain('code.example.org:8443')
    expect(view.body).not.toMatch(/user|secret|team|GitHub|glab|signed out/i)
    expect(view.action).toBeNull()
    expect(copy('unknown').body).toContain('Git remote')
    expect(copy('unknown', 'github.com/org/repo').body).toContain('GitHub')
    expect(copy('unknown', 'gitlab.com/org/repo').body).toContain('GitLab')
    expect(copy('unknown', 'bitbucket.org/org/repo').body).toContain('Bitbucket Cloud')
  })

  test('GitLab distinguishes sign-in, access, host registration and rate limits', () => {
    const gitlab = (error: string) => copy(error, 'git@code.example.org:team/sub/app.git').body
    expect(gitlab('Unknown Git host code.example.org.')).toContain('register the host')
    expect(gitlab('GitLab authentication is unavailable for code.example.org.')).toContain('glab')
    const rejected = gitlab('GitLab authentication was rejected. GitLab said: private text')
    expect(rejected).toContain('GitLab on code.example.org rejected')
    expect(rejected).not.toContain('private text')
    expect(gitlab('GitLab refused this operation for the configured account.')).toContain('permissions')
    expect(gitlab('GitLab could not find this project or resource.')).toContain('project URL')
    expect(gitlab('GitLab rate-limited this request; try again later.')).toContain('Wait')
  })

  test('Bitbucket gives a token check without assuming a missing sign-in', () => {
    const advice = reviewGuidance('Bitbucket could not access this resource. Check repository access.')
    expect(partialCopy(['docs'], true, advice).body).toContain('Bitbucket token')
    expect(reviewGuidance('Bitbucket API tokens require BITBUCKET_EMAIL.')).toContain('BITBUCKET_EMAIL')
    expect(reviewGuidance('Bitbucket rate limit reached. Try again later.')).toContain('Wait')
    expect(reviewGuidance('Bitbucket pipelines need credentials on the daemon.')).toContain('BITBUCKET_ACCESS_TOKEN')
  })

  test('network and offline failures direct users to the project machine', () => {
    expect(copy("This project's machine is offline. Try again when it's back.").body).toContain('offline')
    expect(copy('gh pr list: no such host', 'github.com/acme/app').body).toContain('reach GitHub')
    expect(copy('Bitbucket request failed', 'bitbucket.org/org/repo').body).toContain('network')
    expect(copy('GitLab returned HTTP 503.', 'gitlab.com/org/repo').body).toContain('GitLab returned a server error')
    expect(copy('GitLab authentication was rejected.', 'bitbucket.org/acme/app').body).not.toContain('GitLab')
    expect(copy('HTTP 429').body).toContain('Wait')
  })
})
