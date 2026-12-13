// Regenerate the bundled release history from CHANGELOG.md:
//   bun apps/gpuix/scripts/gen-release-history.ts
// Run it in the release bump, beside the changelog entry. The packaged app
// reads only the JSON (it is bundled into the compiled binary); the changelog
// itself does not ship. `releaseHistory.test.ts` guards the pair.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseReleaseHistory } from '../src/platform/releaseHistory.ts'

const root = path.resolve(import.meta.dir, '../../..')
const entries = parseReleaseHistory(readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'))
if (!entries.length) throw Error('CHANGELOG.md has no release sections')
const out = path.join(root, 'apps/gpuix/src/platform/releaseHistory.json')
writeFileSync(out, `${JSON.stringify(entries, null, 2)}\n`)
console.log(`${entries.length} releases, newest ${entries[0]!.version} → ${path.relative(root, out)}`)
