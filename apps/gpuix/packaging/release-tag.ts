import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function writePackagedReleaseTag(resources: string, version: string, tag = process.env.KOKO_RELEASE_TAG) {
  if (tag !== undefined && (tag !== `release-v${version}` && tag !== `nightly-v${version}` || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))) {
    throw Error('The packaged release tag does not match the workspace version.')
  }
  writeFileSync(join(resources, 'release-tag'), tag ?? '')
}

export function readPackagedReleaseTag(resources: string | undefined) {
  if (!resources) return undefined
  try {
    return readFileSync(join(resources, 'release-tag'), 'utf8').trim() || undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
