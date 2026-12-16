import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseTag } from './release-tag.mjs'

// Never retry an executed step, a cancelled workflow, or more than one job.
// Re-read the current attempt in case someone already started a manual rerun.
export function retryCandidate(run, api) {
  if (run.path !== '.github/workflows/release.yml' || run.event !== 'push'
    || run.status !== 'completed' || run.conclusion !== 'failure' || run.run_attempt !== 1
    || !['release', 'nightly'].includes(releaseTag(run.head_branch)?.channel)) return
  const { jobs, total_count } = api(`actions/runs/${run.id}/attempts/1/jobs?per_page=100`)
  if (jobs.length !== total_count) return
  const failed = jobs.filter(job => !['success', 'skipped'].includes(job.conclusion))
  if (failed.length !== 1) return
  const [job] = failed
  if (job.conclusion !== 'cancelled' || job.runner_id !== 0 || job.steps?.length !== 0
    || !job.labels.includes('macos-15')
    || !/^(?:build-local-artifacts \(|custom-desktop \/ bundle \(gpuix )(?:aarch64|x86_64)-apple-darwin\)$/.test(job.name)) return
  const annotations = api(`check-runs/${job.id}/annotations`)
  if (!annotations.some(a => a.message === 'The job was not acquired by Runner of type hosted even after multiple attempts')) return
  if (api(`commits/refs/tags/${run.head_branch}`).sha !== run.head_sha) return
  return job.id
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { workflow_run: event } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const repo = process.env.GITHUB_REPOSITORY
  const api = path => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }))
  const id = retryCandidate(api(`actions/runs/${event.id}`), api)
  if (id) {
    console.log(`Requesting one retry of unassigned Mac job ${id} and its dependent jobs`)
    execFileSync('gh', ['api', '-X', 'POST', `repos/${repo}/actions/jobs/${id}/rerun`], { stdio: 'inherit' })
  } else {
    console.log('No eligible Mac runner acquisition failure.')
  }
}
