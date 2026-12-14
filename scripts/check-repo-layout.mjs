import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// PR evidence captures live on the dedicated pr-screenshot branch, never in
// this tree. Folders merged here once polluted main with 157 capture files;
// this check keeps them out.
const SCREENSHOT_FOLDER = /^(pr-)?screenshots?-\d+$/

export function findScreenshotFolders(entries) {
  return entries.filter(entry => SCREENSHOT_FOLDER.test(entry)).sort()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), '../..')
  const offenders = findScreenshotFolders(readdirSync(root))
  if (offenders.length > 0) {
    console.error(
      `PR screenshot folders must not land in this tree: ${offenders.join(', ')}\n` +
        'Put captures on the pr-screenshot branch under pr-screenshots-<issue>/ ' +
        'and link them with SHA-pinned blob URLs instead.',
    )
    process.exit(1)
  }
}
