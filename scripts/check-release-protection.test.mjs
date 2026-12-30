import assert from 'node:assert/strict'
import test from 'node:test'
import { ENVIRONMENTS, decide, evaluate, rulesetCovers } from './check-release-protection.mjs'

const repo = 'owner/koko'
const tagPolicies = { branch_policies: [{ type: 'tag', name: 'release-v*' }, { type: 'tag', name: 'nightly-v*' }] }
const goodEnvironment = {
  protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User', reviewer: { login: 'someone' } }] }],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
}
const goodEnvironments = Object.fromEntries(ENVIRONMENTS.map(({ name }) => [name, goodEnvironment]))

function fakeApi({ protectedMain = false, rulesets = [], environments = {}, policies = {}, fail = [] } = {}) {
  const routes = new Map([
    [`repos/${repo}`, { default_branch: 'main' }],
    [`repos/${repo}/branches/main`, { name: 'main', protected: protectedMain }],
    [`repos/${repo}/rulesets?includes_parents=true&per_page=100`, rulesets.map(({ id, enforcement }) => ({ id, enforcement }))],
    ...rulesets.map(set => [`repos/${repo}/rulesets/${set.id}`, set]),
    ...Object.entries(environments).map(([name, env]) => [`repos/${repo}/environments/${name}`, env]),
    ...Object.entries(policies).map(([name, list]) => [`repos/${repo}/environments/${name}/deployment-branch-policies`, list]),
  ])
  for (const { name, tagOnly } of ENVIRONMENTS) {
    if (tagOnly && environments[name] && !policies[name]) {
      routes.set(`repos/${repo}/environments/${name}/deployment-branch-policies`, tagPolicies)
    }
  }
  return async path => {
    if (fail.includes(path) || !routes.has(path)) throw Object.assign(new Error('nope'), { status: 404 })
    return routes.get(path)
  }
}

const tagRuleset = { id: 2, enforcement: 'active', target: 'tag', conditions: { ref_name: { include: ['refs/tags/release-v*', 'refs/tags/nightly-v*'], exclude: [] } }, rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }] }
const branchRuleset = { id: 1, enforcement: 'active', target: 'branch', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: [{ type: 'pull_request' }, { type: 'non_fast_forward' }, { type: 'deletion' }] }

test('fully protected repository passes and attests what was seen', async () => {
  const { problems, attestation } = await evaluate(fakeApi({ rulesets: [branchRuleset, tagRuleset], environments: goodEnvironments }), repo)
  assert.deepEqual(problems, [])
  assert.equal(attestation.branch_protected, true)
  assert.deepEqual(attestation.tag_rulesets, { 'release-v*': true, 'nightly-v*': true })
  assert.equal(attestation.environments['koko-desktop-release-signing'].reviewers, 1)
  assert.equal(attestation.environments['koko-desktop-release-signing'].prevent_self_review, true)
  assert.deepEqual(attestation.environments['koko-release-publication'].deployment_policies, tagPolicies.branch_policies)
  assert.ok(!JSON.stringify(attestation).includes('someone'), 'attestation must not name reviewers')
  const classic = await evaluate(fakeApi({ protectedMain: true, rulesets: [tagRuleset], environments: goodEnvironments }), repo)
  assert.deepEqual(classic.problems, [])
})

test('today: unprotected main, no rulesets, unreadable environments all fail closed', async () => {
  const { problems, attestation } = await evaluate(fakeApi(), repo)
  assert.equal(problems.length, 6)
  assert.match(problems[0], /main is not protected/)
  assert.match(problems[1], /release-v\*/)
  assert.match(problems[2], /nightly-v\*/)
  assert.match(problems[3], /could not read the koko-release-publication environment/)
  assert.match(problems[4], /could not read the koko-desktop-release-signing environment/)
  assert.match(problems[5], /could not read the koko-android-release-signing environment/)
  assert.equal(attestation.branch_protected, false)
  assert.equal(attestation.environments['koko-release-publication'].readable, false)
})

test('rulesets that are evaluate-only, incomplete or exclude the tags do not count', async () => {
  const { problems } = await evaluate(fakeApi({
    protectedMain: true,
    rulesets: [
      { ...tagRuleset, id: 3, enforcement: 'evaluate' },
      { ...tagRuleset, id: 4, rules: [{ type: 'deletion' }] },
      { ...tagRuleset, id: 5, conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/nightly-v*'] } } },
    ],
    environments: goodEnvironments,
  }), repo)
  assert.deepEqual(problems, ['no active tag ruleset restricts creating, updating and deleting nightly-v* tags'])
})

test('every signing and publication environment needs reviewers and self-review prevention', async () => {
  const base = { protectedMain: true, rulesets: [tagRuleset] }
  const none = { ...goodEnvironment, protection_rules: [] }
  const { problems } = await evaluate(fakeApi({ ...base, environments: { ...goodEnvironments, 'koko-android-release-signing': none } }), repo)
  assert.deepEqual(problems, ['koko-android-release-signing has no required reviewers'])
  const selfReview = { ...goodEnvironment, protection_rules: [{ type: 'required_reviewers', prevent_self_review: false, reviewers: [{ type: 'User' }] }] }
  const again = await evaluate(fakeApi({ ...base, environments: { ...goodEnvironments, 'koko-desktop-release-signing': selfReview } }), repo)
  assert.deepEqual(again.problems, ['koko-desktop-release-signing allows self-review: turn on "Prevent self-review"'])
})

test('publication and desktop signing accept only release and nightly tag deployments', async () => {
  const base = { protectedMain: true, rulesets: [tagRuleset], environments: goodEnvironments }
  const withBranch = { branch_policies: [...tagPolicies.branch_policies, { type: 'branch', name: 'main' }] }
  const { problems } = await evaluate(fakeApi({ ...base, policies: { 'koko-desktop-release-signing': withBranch } }), repo)
  assert.deepEqual(problems, ['koko-desktop-release-signing deployment policies must be exactly the release-v* and nightly-v* tags, with no branch policies'])
  const open = { ...goodEnvironment, deployment_branch_policy: { protected_branches: false, custom_branch_policies: false } }
  const again = await evaluate(fakeApi({ ...base, environments: { ...goodEnvironments, 'koko-release-publication': open } }), repo)
  assert.match(again.problems[0], /koko-release-publication accepts deployments from any branch or tag/)
})

test('ruleset patterns match like GitHub ref globs', () => {
  const set = { conditions: { ref_name: { include: ['refs/tags/release-v*'], exclude: [] } } }
  assert.ok(rulesetCovers(set, 'refs/tags/release-v1.2.3', 'main'))
  assert.ok(!rulesetCovers(set, 'refs/tags/nightly-v1.2.3', 'main'))
  assert.ok(rulesetCovers({ conditions: { ref_name: { include: ['~ALL'] } } }, 'refs/tags/x', 'main'))
})

test('waiver applies to the named tag only, and staging is never gated', () => {
  const problems = ['main is not protected']
  assert.deepEqual(decide('release-v1.0.0', problems, ''), { ok: false, waived: false, problems })
  assert.deepEqual(decide('release-v1.0.0', problems, 'release-v0.9.9'), { ok: false, waived: false, problems })
  assert.deepEqual(decide('release-v1.0.0', problems, ' release-v1.0.0 '), { ok: true, waived: true, problems })
  assert.deepEqual(decide('staging-v1.0.0', problems, ''), { ok: true, waived: false, problems: [] })
  assert.deepEqual(decide('nightly-v1.0.0', [], ''), { ok: true, waived: false, problems: [] })
})
