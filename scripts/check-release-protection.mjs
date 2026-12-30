import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

// Publish gate for #6: a stable or nightly release is published only while the repository
// protections RELEASING.md relies on are in place. Read with the workflow token (repository
// metadata access), so it fails closed whenever a protection cannot be seen.
//
// Required:
//   1. `main` is protected, by classic branch protection or by an active branch ruleset that
//      requires pull requests and blocks force pushes and deletion.
//   2. An active tag ruleset covers release-v* and nightly-v* tags and restricts their creation,
//      update and deletion.
//   3. The publication and signing environments require reviewers and prevent self-review.
//      Publication and desktop signing also accept only release-v* and nightly-v* tag
//      deployments, never a branch. Android signing keeps its branch policy because manual
//      Android builds run from main.
//
// A single release may proceed without them only when the repository variable
// KOKO_RELEASE_PROTECTION_WAIVER names that exact tag. The waiver is per tag on purpose, so it
// can never become a standing bypass. Either way the run summary records a redacted attestation:
// which protections were seen, reviewer counts, and deployment policies. Reviewer identities,
// secret names, and secret values are never recorded.

export const ENVIRONMENT = 'koko-release-publication'
export const ENVIRONMENTS = [
  { name: ENVIRONMENT, tagOnly: true },
  { name: 'koko-desktop-release-signing', tagOnly: true },
  { name: 'koko-android-release-signing', tagOnly: false },
]
export const PROTECTED_TAGS = ['release-v', 'nightly-v']

const BRANCH_RULES = ['pull_request', 'non_fast_forward', 'deletion']
const TAG_RULES = ['creation', 'update', 'deletion']
const TAG_POLICIES = PROTECTED_TAGS.map(prefix => `${prefix}*`)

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
 * an error carrying `status` when the request fails. Returns the problems found plus a
 * redacted attestation of what was actually seen, safe to publish in a run summary.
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
  const branchProtected = branch ? Boolean(branch.protected || branchRuleset) : null
  if (branch && !branchProtected) {
    problems.push(`${defaultBranch} is not protected: add branch protection or an active ruleset requiring pull requests and blocking force pushes and deletion`)
  }

  const tagRulesets = {}
  for (const prefix of PROTECTED_TAGS) {
    const sample = `refs/tags/${prefix}0.0.0`
    tagRulesets[`${prefix}*`] = rulesets.some(set => set.target === 'tag' && rulesetCovers(set, sample, defaultBranch) && hasRules(set, TAG_RULES))
    if (!tagRulesets[`${prefix}*`]) {
      problems.push(`no active tag ruleset restricts creating, updating and deleting ${prefix}* tags`)
    }
  }

  const environments = {}
  for (const { name, tagOnly } of ENVIRONMENTS) {
    const environment = await read(`repos/${repo}/environments/${name}`, `the ${name} environment`)
    const record = { readable: Boolean(environment), reviewers: null, prevent_self_review: null, deployment_policies: null }
    environments[name] = record
    if (!environment) continue
    const reviewers = (environment.protection_rules ?? []).find(rule => rule.type === 'required_reviewers')
    record.reviewers = (reviewers?.reviewers ?? []).length
    record.prevent_self_review = Boolean(reviewers?.prevent_self_review)
    if (!record.reviewers) problems.push(`${name} has no required reviewers`)
    else if (!record.prevent_self_review) problems.push(`${name} allows self-review: turn on "Prevent self-review"`)
    if (!tagOnly) continue
    if (!environment.deployment_branch_policy?.custom_branch_policies) {
      record.deployment_policies = []
      problems.push(`${name} accepts deployments from any branch or tag: limit it to ${TAG_POLICIES.join(' and ')} tags`)
      continue
    }
    const policies = await read(`repos/${repo}/environments/${name}/deployment-branch-policies`, `the ${name} deployment policies`)
    if (!policies) continue
    record.deployment_policies = (policies.branch_policies ?? []).map(policy => ({ type: policy.type, name: policy.name }))
    const tagPolicies = record.deployment_policies.filter(policy => policy.type === 'tag').map(policy => policy.name)
    const branchPolicies = record.deployment_policies.filter(policy => policy.type !== 'tag')
    if (branchPolicies.length || TAG_POLICIES.some(pattern => !tagPolicies.includes(pattern)) || tagPolicies.some(pattern => !TAG_POLICIES.includes(pattern))) {
      problems.push(`${name} deployment policies must be exactly the ${TAG_POLICIES.join(' and ')} tags, with no branch policies`)
    }
  }

  const attestation = {
    repository: repo,
    default_branch: defaultBranch,
    branch_protected: branchProtected,
    tag_rulesets: tagRulesets,
    environments,
    problems,
  }
  return { problems, attestation }
}

/** The gate's decision for a tag: proceed, proceed under a waiver, or refuse. */
export function decide(tag, problems, waiver) {
  if (tag.startsWith('staging-v')) return { ok: true, waived: false, problems: [] }
  if (!problems.length) return { ok: true, waived: false, problems }
  if ((waiver ?? '').trim() === tag) return { ok: true, waived: true, problems }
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
  const { problems, attestation } = tag.startsWith('staging-v')
    ? { problems: [], attestation: null }
    : await evaluate(api, repo)
  const result = decide(tag, problems, process.env.KOKO_RELEASE_PROTECTION_WAIVER)
  const lines = result.problems.map(problem => `- ${problem}`)
  const headline = !result.problems.length
    ? `Release protections verified for ${tag}.`
    : result.waived
      ? [`**Published under a waiver for ${tag}.** Missing protections:`, ...lines].join('\n')
      : [`**Publishing ${tag} refused: release protections are missing.**`, ...lines, '', `Fix them (see RELEASING.md), or set the repository variable KOKO_RELEASE_PROTECTION_WAIVER to ${tag} to publish this one tag anyway.`].join('\n')
  const record = attestation && {
    ...attestation,
    tag,
    checked_at: new Date().toISOString(),
    decision: result.waived ? 'waived' : result.ok ? 'verified' : 'refused',
  }
  const summary = record
    ? `${headline}\n\nRedacted protection attestation for ${tag}:\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\``
    : headline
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
