#!/usr/bin/env node
// Publish the Dev channel feed after a nightly release.
//
// Dev clients read one fixed URL:
//   releases/download/dev-feed/latest-nightly.json
// GitHub only serves releases/latest/download from the latest stable
// release, so the subscription is a rolling dev-feed prerelease whose
// latest-nightly.json asset this script replaces with each nightly
// manifest. The manifest platform entries point at the dated nightly
// tag assets, and the copy on the nightly release itself still
// describes that one release. Stable publishing never runs this.
//
//   node scripts/publish-dev-feed.mjs --tag nightly-vX.Y.Z-nightly.YYYYMMDD.N \
//     --manifest target/distrib/latest-nightly.json --commit <sha>
//
// The dev-feed prerelease is created when absent and is never Latest.
// The host job concurrency group serializes nightly publishers, so two
// runs cannot replace the asset at the same time.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseTag } from './release-tag.mjs'

export const DEV_FEED_TAG = 'dev-feed'
export const DEV_FEED_ASSET = 'latest-nightly.json'

const NOTES = [
  'Rolling Dev channel feed.',
  '',
  '`latest-nightly.json` on this prerelease always describes the newest',
  'published nightly, and its platform entries download from that nightly',
  'tag. Install a dated nightly prerelease, not this feed release.',
].join('\n')

export function publishDevFeed({ tag, manifest, commit, repo, run }) {
  const release = releaseTag(tag)
  if (release?.channel !== 'nightly') {
    throw new Error(`The Dev feed only follows nightly tags, not ${tag}.`)
  }
  if (basename(manifest) !== DEV_FEED_ASSET) {
    throw new Error(`The Dev feed asset must be named ${DEV_FEED_ASSET}, not ${basename(manifest)}.`)
  }
  const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
  if (parsed.version !== release.version) {
    throw new Error(`${DEV_FEED_ASSET} describes ${parsed.version}, not ${tag}.`)
  }
  const urls = Object.values(parsed.platforms ?? {}).map(platform => platform?.url)
  if (!urls.length || urls.some(url => !url?.includes(`/releases/download/${tag}/`))) {
    throw new Error(`${DEV_FEED_ASSET} platform entries must download from ${tag}.`)
  }

  const gh = run ?? (args => execFileSync('gh', args, { encoding: 'utf8' }))
  const repoArgs = repo ? ['--repo', repo] : []
  let exists = true
  try {
    gh(['release', 'view', DEV_FEED_TAG, ...repoArgs, '--json', 'tagName'])
  } catch {
    exists = false
  }
  if (!exists) {
    if (!commit) throw new Error('Creating the dev-feed prerelease needs the nightly commit.')
    gh([
      'release', 'create', DEV_FEED_TAG, ...repoArgs,
      '--prerelease', '--latest=false', '--target', commit,
      '--title', 'Dev feed', '--notes', NOTES, manifest,
    ])
    return 'created'
  }
  // Enforce the contract on every nightly, even if the feed release was
  // edited by hand: prerelease, published, never Latest.
  gh(['release', 'edit', DEV_FEED_TAG, ...repoArgs, '--prerelease', '--latest=false', '--draft=false'])
  gh(['release', 'upload', DEV_FEED_TAG, ...repoArgs, manifest, '--clobber'])
  return 'replaced'
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(
    process.argv.slice(2).map((arg, i, all) => {
      if (!arg.startsWith('--')) return []
      const eq = arg.indexOf('=')
      return eq === -1 ? [arg.slice(2), all[i + 1] ?? ''] : [arg.slice(2, eq), arg.slice(eq + 1)]
    }).filter(pair => pair.length),
  )
  try {
    const tag = args.tag || process.env.GITHUB_REF_NAME
    const result = publishDevFeed({
      tag,
      manifest: args.manifest || 'target/distrib/latest-nightly.json',
      commit: args.commit || process.env.GITHUB_SHA,
      repo: args.repo || process.env.GITHUB_REPOSITORY,
    })
    console.log(`Dev feed ${result}: ${DEV_FEED_TAG}/${DEV_FEED_ASSET} now describes ${tag}.`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
