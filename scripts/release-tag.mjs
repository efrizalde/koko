import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceVersion } from './ci-paths.mjs'

const versionPattern = '(?:0|[1-9][0-9]*)'
const tagPattern = new RegExp(`^(release|nightly|staging)-v(${versionPattern}\\.${versionPattern}\\.${versionPattern})(?![\\s\\S])`)

export function releaseTag(tag) {
  const [, channel, version] = tagPattern.exec(tag ?? '') ?? []
  return channel ? { channel, version, branch: channel === 'staging' ? 'development' : 'main' } : null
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

export function validateTag(git, tag, eventSha) {
  const release = releaseTag(tag)
  if (!release || !sha.test(eventSha ?? '')) throw new Error('Expected release-vX.Y.Z, nightly-vX.Y.Z or staging-vX.Y.Z and a Git commit SHA.')
  const commit = git('rev-parse', '--verify', `${eventSha}^{commit}`)
  if (git('rev-parse', '--verify', ref(tag)) !== commit || git('rev-parse', 'HEAD') !== commit) {
    throw new Error(`${tag} and the checkout must both point to the triggering commit.`)
  }
  if (workspaceVersion(git('show', `${commit}:Cargo.toml`)) !== release.version) {
    throw new Error(`${tag} must match [workspace.package].version at ${commit}.`)
  }
  requireAncestor(git, commit, `refs/remotes/origin/${release.branch}`, `${tag} is not reachable from ${release.branch}.`)
  return { ...release, commit }
}

function compareVersions(a, b) {
  const left = a.split('.')
  const right = b.split('.')
  for (let i = 0; i < 3; i++) {
    const diff = left[i].length - right[i].length || left[i].localeCompare(right[i])
    if (diff) return diff
  }
  return 0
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
    const tag = process.env.GITHUB_REF_NAME
    const { channel, commit, version } = validateTag(git, tag, process.env.GITHUB_SHA)
    if (mode === 'validate') {
      appendFileSync(process.env.GITHUB_OUTPUT, `channel=${channel}\ncommit=${commit}\ntag-flag=--tag=v${version}\n`)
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
      throw new Error('Expected validate, notes or manifest.')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
