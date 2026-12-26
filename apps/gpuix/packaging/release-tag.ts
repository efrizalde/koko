import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function writePackagedReleaseTag(resources: string, version: string, tag = process.env.KOKO_RELEASE_TAG) {
  const plain = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
  const nightly = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-nightly\.[0-9]{8}\.[1-9]\d*$/.test(version)
  if (tag !== undefined && (nightly ? tag !== `nightly-v${version}` : !plain || tag !== `release-v${version}` && tag !== `nightly-v${version}`)) {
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
