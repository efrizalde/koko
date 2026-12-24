import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseTag } from './release-tag.mjs'

// Hosted macOS capacity can cancel both Mac jobs of a stage before either
// acquires a runner, so one-job-only retry never fired in practice. Retry
// only when every failed job is an unassigned Mac job with GitHub's hosted
// capacity annotation, at most two jobs, and at most three automatic
// retries (attempts 1-3 may retry; attempt 4 is manual review). Never retry
// an executed step or a cancelled workflow. Re-read the current attempt in
// case someone already started a manual rerun.
export function retryCandidate(run, api) {
  if (run.path !== '.github/workflows/release.yml' || run.event !== 'push'
    || run.status !== 'completed' || run.conclusion !== 'failure' || run.run_attempt > 3
    || !['release', 'nightly'].includes(releaseTag(run.head_branch)?.channel)) return
  const { jobs, total_count } = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`)
  if (jobs.length !== total_count) return
  const failed = jobs.filter(job => !['success', 'skipped'].includes(job.conclusion))
  if (failed.length < 1 || failed.length > 2) return
  for (const job of failed) {
    if (job.conclusion !== 'cancelled' || job.runner_id !== 0 || job.steps?.length !== 0
      || !job.labels.includes('macos-15')
      || !/^(?:build-local-artifacts \(|custom-desktop \/ bundle \(gpuix )(?:aarch64|x86_64)-apple-darwin\)$/.test(job.name)) return
    const annotations = api(`check-runs/${job.id}/annotations`)
    if (!annotations.some(a => a.message === 'The job was not acquired by Runner of type hosted even after multiple attempts')) return
  }
  if (api(`commits/refs/tags/${run.head_branch}`).sha !== run.head_sha) return
  return failed.map(job => job.id)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { workflow_run: event } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const repo = process.env.GITHUB_REPOSITORY
  const api = path => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }))
  const ids = retryCandidate(api(`actions/runs/${event.id}`), api)
  if (ids) {
    // Rerun-failed-jobs keeps every successful job and reruns the failed
    // Mac jobs plus their dependents in one attempt.
    console.log(`Requesting retry of unassigned Mac jobs ${ids.join(', ')} and their dependent jobs`)
    execFileSync('gh', ['api', '-X', 'POST', `repos/${repo}/actions/runs/${event.id}/rerun-failed-jobs`], { stdio: 'inherit' })
  } else {
    console.log('No eligible Mac runner acquisition failure.')
  }
}
