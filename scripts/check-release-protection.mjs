import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { releaseTag } from './release-tag.mjs'

// Publish gate for #6: a stable or nightly release is published only while the repository
// protections RELEASING.md relies on are in place. Read with the workflow token (repository
// metadata access), so it fails closed whenever a protection cannot be seen.
//
// Required:
//   1. `main` is protected, by classic branch protection or by an active branch ruleset that
//      requires pull requests and blocks force pushes and deletion.
//   2. An active tag ruleset covers release-v* and nightly-v* tags and restricts their creation,
//      update and deletion.
//   3. The publication environment requires reviewers and prevents self-review.
//
// A single release may proceed without them only when the repository variable
// KOKO_RELEASE_PROTECTION_WAIVER names that exact tag. The waiver is per tag on purpose, so it
// can never become a standing bypass, and the run summary records that it was used.
// One standing exception, opt-in by the same variable: the value `nightly-daily`
// waives dated nightly prereleases only (nightly-vX.Y.Z-nightly.YYYYMMDD.N), so
// the daily automation can publish while stable and plain nightly tags still
// need protections or a waiver naming their exact tag.

export const ENVIRONMENT = 'koko-release-publication'
export const PROTECTED_TAGS = ['release-v', 'nightly-v']

const BRANCH_RULES = ['pull_request', 'non_fast_forward', 'deletion']
const TAG_RULES = ['creation', 'update', 'deletion']

function globMatches(pattern, name) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(name)
}

/** Whether a ruleset's ref conditions cover `ref` (a full `refs/...` name). */
export function rulesetCovers(ruleset, ref, defaultBranch) {
  const names = ruleset.conditions?.ref_name ?? {}
  const expand = pattern => pattern === '~DEFAULT_BRANCH' ? `refs/heads/${defaultBranch}` : pattern === '~ALL' ? '**' : pattern
  const include = (names.include ?? []).map(expand)
  const exclude = (names.exclude ?? []).map(expand)
  return include.some(pattern => globMatches(pattern, ref)) && !exclude.some(pattern => globMatches(pattern, ref))
}

function hasRules(ruleset, types) {
  const present = new Set((ruleset.rules ?? []).map(rule => rule.type))
  return types.every(type => present.has(type))
}

/**
 * Evaluate the protections. `api(path)` returns the parsed JSON for a REST path, or throws
 * an error carrying `status` when the request fails.
 */
export async function evaluate(api, repo) {
  const problems = []
  const read = async (path, what) => {
    try {
      return await api(path)
    } catch (error) {
      problems.push(`could not read ${what} (${error.status ?? 'error'}); grant the workflow read access or record a waiver`)
      return null
    }
  }

  const info = await read(`repos/${repo}`, 'the repository')
  const defaultBranch = info?.default_branch ?? 'main'
  const summaries = (await read(`repos/${repo}/rulesets?includes_parents=true&per_page=100`, 'the repository rulesets')) ?? []
  const rulesets = []
  for (const summary of summaries) {
    if (summary.enforcement !== 'active') continue
    const detail = await read(`repos/${repo}/rulesets/${summary.id}`, `ruleset ${summary.id}`)
    if (detail) rulesets.push(detail)
  }

  const branch = await read(`repos/${repo}/branches/${defaultBranch}`, `the ${defaultBranch} branch`)
  const branchRuleset = rulesets.some(set => set.target === 'branch' && rulesetCovers(set, `refs/heads/${defaultBranch}`, defaultBranch) && hasRules(set, BRANCH_RULES))
  if (branch && !branch.protected && !branchRuleset) {
    problems.push(`${defaultBranch} is not protected: add branch protection or an active ruleset requiring pull requests and blocking force pushes and deletion`)
  }

  for (const prefix of PROTECTED_TAGS) {
    const sample = `refs/tags/${prefix}0.0.0`
    if (!rulesets.some(set => set.target === 'tag' && rulesetCovers(set, sample, defaultBranch) && hasRules(set, TAG_RULES))) {
      problems.push(`no active tag ruleset restricts creating, updating and deleting ${prefix}* tags`)
    }
  }

  const environment = await read(`repos/${repo}/environments/${ENVIRONMENT}`, `the ${ENVIRONMENT} environment`)
  if (environment) {
    const reviewers = (environment.protection_rules ?? []).find(rule => rule.type === 'required_reviewers')
    if (!reviewers || !(reviewers.reviewers ?? []).length) problems.push(`${ENVIRONMENT} has no required reviewers`)
    else if (!reviewers.prevent_self_review) problems.push(`${ENVIRONMENT} allows self-review: turn on "Prevent self-review"`)
  }
  return problems
}

/** The gate's decision for a tag: proceed, proceed under a waiver, or refuse. */
export function decide(tag, problems, waiver) {
  if (tag.startsWith('staging-v')) return { ok: true, waived: false, problems: [] }
  if (!problems.length) return { ok: true, waived: false, problems }
  const named = (waiver ?? '').trim()
  if (named === tag) return { ok: true, waived: true, problems }
  if (named === 'nightly-daily' && releaseTag(tag)?.nightlyDate) return { ok: true, waived: true, problems }
  return { ok: false, waived: false, problems }
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY
  const tag = process.env.GITHUB_REF_NAME
  if (!repo || !tag) throw new Error('GITHUB_REPOSITORY and GITHUB_REF_NAME are required.')
  const api = async path => {
    try {
      return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }))
    } catch (error) {
      const status = /HTTP (\d{3})/.exec(String(error.stderr ?? ''))?.[1]
      throw Object.assign(new Error(`gh api ${path} failed`), { status: status ? Number(status) : undefined })
    }
  }
  const problems = tag.startsWith('staging-v') ? [] : await evaluate(api, repo)
  const result = decide(tag, problems, process.env.KOKO_RELEASE_PROTECTION_WAIVER)
  const lines = result.problems.map(problem => `- ${problem}`)
  const summary = !result.problems.length
    ? `Release protections verified for ${tag}.`
    : result.waived
      ? [`**Published under a waiver for ${tag}.** Missing protections:`, ...lines].join('\n')
      : [`**Publishing ${tag} refused: release protections are missing.**`, ...lines, '', `Fix them (see RELEASING.md), or set the repository variable KOKO_RELEASE_PROTECTION_WAIVER to ${tag} to publish this one tag anyway${releaseTag(tag)?.nightlyDate ? ', or to nightly-daily to waive dated nightly prereleases' : ''}.`].join('\n')
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  if (!result.ok) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
