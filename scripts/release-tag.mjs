import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceVersion } from './ci-paths.mjs'

const versionPattern = '(?:0|[1-9][0-9]*)'
const corePattern = `${versionPattern}\\.${versionPattern}\\.${versionPattern}`
// Daily nightlies carry a dated prerelease suffix, for example
// nightly-v0.3.9-nightly.20261221.1. The core is the next stable version, so
// the nightly sorts after the last stable and before that stable ships.
// Plain nightly-vX.Y.Z stays valid for a manual nightly of the workspace
// version. Stable and staging tags never carry a suffix.
const tagPattern = new RegExp(`^(release|nightly|staging)-v(${corePattern}(?:-nightly\\.([0-9]{8})\\.(${versionPattern}))?)(?![\\s\\S])`)

function validDate(digits) {
  const year = Number(digits.slice(0, 4)), month = Number(digits.slice(4, 6)), day = Number(digits.slice(6, 8))
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

export function releaseTag(tag) {
  const [, channel, version, date, sequence] = tagPattern.exec(tag ?? '') ?? []
  if (!channel) return null
  if (date && (channel !== 'nightly' || sequence === '0' || !validDate(date))) return null
  const core = version.split('-')[0]
  return {
    channel, version, core, branch: channel === 'staging' ? 'development' : 'main',
    ...(date ? { nightlyDate: date, nightlySequence: Number(sequence) } : {}),
  }
}

export function nextPatch(core) {
  const [major, minor, patch] = core.split('.').map(Number)
  return `${major}.${minor}.${patch + 1}`
}

// Semver precedence, including prerelease identifiers: a release is newer
// than its prereleases and numeric identifiers compare as numbers, so
// 0.3.9-nightly.20261221.2 sorts before 0.3.9-nightly.20261222.1 and 0.3.9.
export function compareVersions(a, b) {
  const parse = version => {
    const at = version.indexOf('-')
    const core = at < 0 ? version : version.slice(0, at)
    const pre = at < 0 ? '' : version.slice(at + 1)
    return { core: core.split('.').map(Number), pre: pre ? pre.split('.') : [] }
  }
  const left = parse(a), right = parse(b)
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i]
  if (!left.pre.length || !right.pre.length) return right.pre.length - left.pre.length
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i]
    if (x === y) continue
    const numeric = /^\d+$/
    if (numeric.test(x) && numeric.test(y)) return Number(x) - Number(y)
    if (numeric.test(x) !== numeric.test(y)) return numeric.test(x) ? -1 : 1
    return x < y ? -1 : 1
  }
  return left.pre.length - right.pre.length
}

/**
 * Plan today's nightly from main. `tags` maps tag names to commit SHAs.
 * The core is the workspace version while its stable tag is missing (the
 * bump landed, the stable has not shipped), otherwise the next patch.
 * Skips when main has not moved since the newest nightly, unless forced.
 * A same-day rerun on a newer commit takes the next sequence number.
 */
export function planNightly({ workspace, tags, head, date, force = false }) {
  if (!new RegExp(`^${corePattern}$`).test(workspace ?? '')) {
    throw new Error(`Workspace version ${workspace} is not a stable X.Y.Z version; nightly planning needs main on a stable version.`)
  }
  if (!/^[0-9]{8}$/.test(date ?? '') || !validDate(date)) throw new Error(`Nightly date ${date} is not a YYYYMMDD date.`)
  const nightlies = Object.keys(tags).filter(tag => releaseTag(tag)?.channel === 'nightly')
    .sort((a, b) => compareVersions(releaseTag(b).version, releaseTag(a).version))
  const [latest] = nightlies
  if (latest && tags[latest] === head && !force) {
    // Carry the existing tag so the workflow can dispatch its release if an
    // earlier run tagged but never dispatched, without tagging again.
    return { skip: true, reason: `main has not moved since ${latest}.`, tag: latest, version: releaseTag(latest).version, commit: head }
  }
  const core = tags[`release-v${workspace}`] ? nextPatch(workspace) : workspace
  let sequence = 1
  while (tags[`nightly-v${core}-nightly.${date}.${sequence}`]) sequence++
  const version = `${core}-nightly.${date}.${sequence}`
  if (latest && compareVersions(releaseTag(latest).version, version) >= 0) {
    return { skip: true, reason: `${latest} is already newer than the planned nightly-v${version}.` }
  }
  return { skip: false, tag: `nightly-v${version}`, version, core }
}

const command = (bin, args) => execFileSync(bin, args, {
  encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
}).trim()
const git = (...args) => command('git', args)
const gh = (...args) => JSON.parse(command('gh', ['api', ...args]))
const lines = text => text ? text.split(/\r?\n/) : []
const sha = /^[0-9a-f]{40}$/
const ref = tag => `refs/tags/${tag}^{commit}`

function requireAncestor(git, commit, tip, message) {
  try {
    git('merge-base', '--is-ancestor', commit, tip)
  } catch (error) {
    if (error.status !== 1) throw error
    throw new Error(message)
  }
}

function tagExists(git, tag) {
  try {
    git('rev-parse', '--verify', '--quiet', ref(tag))
    return true
  } catch (error) {
    if (error.status !== 1) throw error
    return false
  }
}

export function validateTag(git, tag, eventSha) {
  const release = releaseTag(tag)
  if (!release || !sha.test(eventSha ?? '')) throw new Error('Expected release-vX.Y.Z, nightly-vX.Y.Z, nightly-vX.Y.Z-nightly.YYYYMMDD.N or staging-vX.Y.Z and a Git commit SHA.')
  const commit = git('rev-parse', '--verify', `${eventSha}^{commit}`)
  if (git('rev-parse', '--verify', ref(tag)) !== commit || git('rev-parse', 'HEAD') !== commit) {
    throw new Error(`${tag} and the checkout must both point to the triggering commit.`)
  }
  const workspace = workspaceVersion(git('show', `${commit}:Cargo.toml`))
  if (release.nightlyDate) {
    // A dated nightly is built from main without a version bump commit:
    // build jobs stamp the nightly version into their checkouts. The core
    // is the workspace version before its stable ships, then the next
    // patch once release-v<workspace> exists. Anything else is a mis-tag
    // that would sort on the wrong side of a stable release.
    const expected = tagExists(git, `release-v${workspace}`) ? nextPatch(workspace) : workspace
    if (release.core !== expected) {
      throw new Error(`${tag} must target ${expected} while [workspace.package].version is ${workspace} at ${commit}.`)
    }
  } else if (workspace !== release.version) {
    throw new Error(`${tag} must match [workspace.package].version at ${commit}.`)
  }
  requireAncestor(git, commit, `refs/remotes/origin/${release.branch}`, `${tag} is not reachable from ${release.branch}.`)
  return { ...release, commit }
}

export function notesRange(git, tag, releases = []) {
  const { channel, version } = releaseTag(tag)
  const duplicate = releases.find(release => release.tag_name === tag)
  if (duplicate) {
    if (duplicate.draft) throw new Error(`A draft for ${tag} already exists. Inspect its assets and remove the draft before retrying; do not move the tag.`)
    throw new Error(`${tag} is already published. Use its existing release or cut a higher version; do not move the tag.`)
  }
  const [previous] = releases.filter(release => !release.draft && releaseTag(release.tag_name)?.channel === channel)
    .map(release => release.tag_name)
    .sort((a, b) => compareVersions(releaseTag(b).version, releaseTag(a).version))
  if (previous && compareVersions(releaseTag(previous).version, version) >= 0) {
    throw new Error(`${tag} is stale: ${previous} is already published. Cut a higher ${channel} version.`)
  }
  const tip = git('rev-parse', '--verify', ref(tag))
  if (!previous) return { commits: lines(git('rev-list', '--topo-order', tip)) }
  let base
  try {
    base = git('rev-parse', '--verify', ref(previous))
  } catch (error) {
    if (error.status !== 128) throw error
    throw new Error(`Published tag ${previous} is missing or was renamed; restore it before generating notes.`)
  }
  requireAncestor(git, base, tip, `Previous tag ${previous} is not an ancestor of ${tag}.`)
  return { previous, commits: lines(git('rev-list', '--topo-order', `${base}..${tip}`)) }
}

export function downloadsSection({ tag, repository, assets }) {
  const { version } = releaseTag(tag)
  const dl = file => `https://github.com/${repository}/releases/download/${tag}/${file}`
  // Links come from the built asset list, never a template: a platform whose
  // bundle failed gets no row instead of a dead download link. Without an
  // asset list (tests, previews) every row shows.
  const present = assets ? new Set(assets) : null
  const link = ([label, file]) => !present || present.has(file) ? `[${label}](${dl(file)})` : null
  const rows = [
    ['**macOS (Apple Silicon)**', [[`Koko ${version} (.dmg)`, `koko-gpuix_${version}_aarch64.dmg`], ['Updater archive (.app.tar.gz)', `koko-gpuix_${version}_aarch64.app.tar.gz`]]],
    ['**macOS (Intel)**', [[`Koko ${version} (.dmg)`, `koko-gpuix_${version}_x86_64.dmg`], ['Updater archive (.app.tar.gz)', `koko-gpuix_${version}_x86_64.app.tar.gz`]]],
    ['**Windows (x64)**', [[`Koko Setup ${version} (.exe)`, `koko-gpuix_${version}_x64-setup.exe`]]],
    ['**Linux (x64)**', [['.deb (Debian/Ubuntu)', `koko-gpuix_${version}_x86_64.deb`], ['.rpm (Fedora/RHEL)', `koko-gpuix_${version}_x86_64.rpm`], ['.AppImage', `koko-gpuix_${version}_x86_64.AppImage`]]],
    ['**Android**', [[`Koko Mobile ${version} (.apk)`, `koko-mobile_${version}.apk`]]],
  ].map(([platform, links]) => [platform, links.map(link).filter(Boolean)])
    .filter(([, links]) => links.length)
    .map(([platform, links]) => `| ${platform} | ${links.join(' \u00b7 ')} |`)
  const cli = [
    ['macOS Apple Silicon', 'koko-aarch64-apple-darwin.tar.xz'],
    ['macOS Intel', 'koko-x86_64-apple-darwin.tar.xz'],
    ['Windows x64', 'koko-x86_64-pc-windows-msvc.zip'],
    ['Linux x64 (musl)', 'koko-x86_64-unknown-linux-musl.tar.xz'],
    ['Linux ARM64 (musl)', 'koko-aarch64-unknown-linux-musl.tar.xz'],
  ].map(([label, file]) => { const text = link([file, file]); return text ? `- ${label}: ${text}` : null }).filter(Boolean)
  const sums = [['sha256.sum', 'sha256.sum'], ['dist-manifest.json', 'dist-manifest.json']].map(link).filter(Boolean)
  if (sums.length) cli.push(`- Checksums &amp; manifests: ${sums.join(' \u00b7 ')}`)
  return [
    '## Downloads', '',
    '| Platform | Installer / Package |', '| --- | --- |',
    ...rows, '',
    '<details>', '<summary>CLI &amp; Daemon only (headless / SSH) and checksums</summary>', '',
    ...cli, '', '</details>',
  ].join('\n')
}

export function notesBody({ tag, previous, commits, pulls, repository, assets }) {
  const url = `https://github.com/${repository}`
  const order = new Map(commits.map((commit, i) => [commit, i]))
  const prs = new Map()
  for (const pr of pulls) {
    if (!pr.merged || pr.baseRefName !== 'main' || !order.has(pr.mergeCommit?.oid)) continue
    if (!pr.author?.login) throw new Error(`Cannot attribute PR #${pr.number}: GitHub did not return an author.`)
    prs.set(pr.number, pr)
  }
  const changes = [...prs.values()].sort((a, b) => order.get(a.mergeCommit.oid) - order.get(b.mergeCommit.oid) || a.number - b.number)
    .map(pr => {
      const title = pr.title.replace(/\s+/g, ' ').replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])
        .replace(/[\\`*_{}\[\]()!~]/g, '\\$&')
      return `- ${title} ([#${pr.number}](${url}/pull/${pr.number})) by @${pr.author.login}`
    })
  const range = previous ? `[${previous}…${tag}](${url}/compare/${previous}...${tag})` : `First ${releaseTag(tag).channel} release; includes main history through [${tag}](${url}/tree/${tag}).`
  return `${downloadsSection({ tag, repository, assets })}\n\n## Changes\n\n${changes.length ? changes.join('\n') : 'No merged main pull requests in this range.'}\n\n${range}\n`
}

function associatedPulls(repository, commits) {
  const [owner, name] = repository.split('/')
  const pulls = []
  for (let i = 0; i < commits.length; i += 25) {
    const fields = commits.slice(i, i + 25).map((commit, index) => `c${index}: object(oid: "${commit}") {
      ... on Commit { associatedPullRequests(first: 50) {
        pageInfo { hasNextPage }
        nodes { number title merged baseRefName mergeCommit { oid } author { login } }
      } }
    }`).join('\n')
    const result = gh('graphql', '-f', `query=query($owner:String!, $name:String!) { repository(owner:$owner,name:$name) { ${fields} } }`, '-f', `owner=${owner}`, '-f', `name=${name}`)
    for (const commit of Object.values(result.data.repository)) {
      const connection = commit?.associatedPullRequests
      if (!connection || connection.pageInfo.hasNextPage) throw new Error('GitHub did not return all associated pull requests for a release commit.')
      pulls.push(...connection.nodes)
    }
  }
  return pulls
}

export function publishedManifest(manifest, tag, notes) {
  return {
    ...manifest,
    announcement_tag: tag,
    announcement_is_prerelease: releaseTag(tag).channel === 'nightly',
    announcement_title: tag,
    announcement_github_body: notes,
    releases: manifest.releases.map(release => {
      const github = release.hosting.github
      return { ...release, hosting: { ...release.hosting, github: {
        ...github, artifact_download_path: github.artifact_download_path.replace(/\/[^/]+$/, `/${tag}`),
      } } }
    }),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, file, ...args] = process.argv.slice(2)
    if (mode === 'nightly-plan') {
      // Runs on main in the nightly workflow: decide today's tag, or skip.
      const head = git('rev-parse', 'HEAD')
      const tags = Object.fromEntries(lines(git('for-each-ref', '--format=%(refname:short) %(objectname) %(*objectname)', 'refs/tags'))
        .map(line => { const [name, object, peeled] = line.split(' '); return [name, peeled || object] }))
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts().map(part => [part.type, part.value]))
      const plan = planNightly({
        workspace: workspaceVersion(readFileSync('Cargo.toml', 'utf8')),
        tags, head, date: `${parts.year}${parts.month}${parts.day}`,
        force: args.includes('--force'),
      })
      console.log(plan.skip ? `Skipping nightly: ${plan.reason}` : `Planning ${plan.tag} at ${head}.`)
      appendFileSync(process.env.GITHUB_OUTPUT,
        `skip=${plan.skip}\n${plan.tag ? `tag=${plan.tag}\nversion=${plan.version}\ncommit=${head}\n` : ''}`)
    } else {
    const tag = process.env.GITHUB_REF_NAME
    const { channel, commit, version } = validateTag(git, tag, process.env.GITHUB_SHA)
    if (mode === 'validate') {
      appendFileSync(process.env.GITHUB_OUTPUT, `channel=${channel}\ncommit=${commit}\nversion=${version}\ntag-flag=--tag=v${version}\n`)
    } else if (mode === 'notes') {
      const repository = process.env.GITHUB_REPOSITORY
      if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Invalid repository for release notes.')
      const releases = gh('--paginate', '--slurp', `repos/${repository}/releases?per_page=100`).flat()
      const range = notesRange(git, tag, releases)
      const distAt = args.indexOf('--dist')
      const assets = distAt >= 0
        ? [...readdirSync(args[distAt + 1]), `koko-mobile_${version}.apk`]
        : undefined
      writeFileSync(file, notesBody({ tag, ...range, repository, assets, pulls: associatedPulls(repository, range.commits) }))
    } else if (mode === 'manifest') {
      const manifest = JSON.parse(readFileSync(file, 'utf8'))
      writeFileSync(file, JSON.stringify(publishedManifest(manifest, tag, readFileSync(args[0], 'utf8')), null, 2) + '\n')
    } else {
      throw new Error('Expected validate, notes, manifest or nightly-plan.')
    }
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
