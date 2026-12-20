import assert from 'node:assert/strict'
import test from 'node:test'
import { ENVIRONMENT, decide, evaluate, rulesetCovers } from './check-release-protection.mjs'

const repo = 'owner/koko'

function fakeApi({ protectedMain = false, rulesets = [], environment = null, fail = [] } = {}) {
  const routes = new Map([
    [`repos/${repo}`, { default_branch: 'main' }],
    [`repos/${repo}/branches/main`, { name: 'main', protected: protectedMain }],
    [`repos/${repo}/rulesets?includes_parents=true&per_page=100`, rulesets.map(({ id, enforcement }) => ({ id, enforcement }))],
    ...rulesets.map(set => [`repos/${repo}/rulesets/${set.id}`, set]),
  ])
  if (environment) routes.set(`repos/${repo}/environments/${ENVIRONMENT}`, environment)
  return async path => {
    if (fail.includes(path) || !routes.has(path)) throw Object.assign(new Error('nope'), { status: 404 })
    return routes.get(path)
  }
}

const tagRuleset = { id: 2, enforcement: 'active', target: 'tag', conditions: { ref_name: { include: ['refs/tags/release-v*', 'refs/tags/nightly-v*'], exclude: [] } }, rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }] }
const branchRuleset = { id: 1, enforcement: 'active', target: 'branch', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: [{ type: 'pull_request' }, { type: 'non_fast_forward' }, { type: 'deletion' }] }
const goodEnvironment = { protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User' }] }] }

test('fully protected repository passes', async () => {
  assert.deepEqual(await evaluate(fakeApi({ rulesets: [branchRuleset, tagRuleset], environment: goodEnvironment }), repo), [])
  assert.deepEqual(await evaluate(fakeApi({ protectedMain: true, rulesets: [tagRuleset], environment: goodEnvironment }), repo), [])
})

test('today: unprotected main, no rulesets, unreadable environment all fail closed', async () => {
  const problems = await evaluate(fakeApi(), repo)
  assert.equal(problems.length, 4)
  assert.match(problems[0], /main is not protected/)
  assert.match(problems[1], /release-v\*/)
  assert.match(problems[2], /nightly-v\*/)
  assert.match(problems[3], /could not read the koko-release-publication environment/)
})

test('rulesets that are evaluate-only, incomplete or exclude the tags do not count', async () => {
  const problems = await evaluate(fakeApi({
    protectedMain: true,
    rulesets: [
      { ...tagRuleset, id: 3, enforcement: 'evaluate' },
      { ...tagRuleset, id: 4, rules: [{ type: 'deletion' }] },
      { ...tagRuleset, id: 5, conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/nightly-v*'] } } },
    ],
    environment: goodEnvironment,
  }), repo)
  assert.deepEqual(problems, ['no active tag ruleset restricts creating, updating and deleting nightly-v* tags'])
})

test('environment needs reviewers and self-review prevention', async () => {
  const base = { protectedMain: true, rulesets: [tagRuleset] }
  assert.match((await evaluate(fakeApi({ ...base, environment: { protection_rules: [] } }), repo))[0], /no required reviewers/)
  const selfReview = { protection_rules: [{ type: 'required_reviewers', prevent_self_review: false, reviewers: [{ type: 'User' }] }] }
  assert.match((await evaluate(fakeApi({ ...base, environment: selfReview }), repo))[0], /allows self-review/)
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

test('the nightly-daily waiver covers dated nightlies only, never stable or plain nightly', () => {
  const problems = ['main is not protected']
  assert.deepEqual(decide('nightly-v1.2.4-nightly.20261221.1', problems, 'nightly-daily'),
    { ok: true, waived: true, problems })
  for (const tag of ['release-v1.2.4', 'nightly-v1.2.4', 'nightly-v1.2.4-nightly.20260230.1']) {
    assert.deepEqual(decide(tag, problems, 'nightly-daily'), { ok: false, waived: false, problems }, tag)
  }
})
