import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Compare against the whole generated workflow plus the checked-in release patch.
const root = fileURLToPath(new URL('..', import.meta.url))
const workflow = '.github/workflows/release.yml'

const scratch = mkdtempSync(path.join(tmpdir(), 'koko-release-workflow-'))
try {
  for (const file of execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')) {
    if (file && existsSync(path.join(root, file))) cpSync(path.join(root, file), path.join(scratch, file))
  }
  const config = path.join(scratch, 'dist-workspace.toml')
  writeFileSync(config, readFileSync(config, 'utf8').replace(/\r\n/g, '\n').replace(/^allow-dirty = .*\n/m, ''))
  execFileSync('dist', ['generate', '--mode=ci'], { cwd: scratch, stdio: ['ignore', 'ignore', 'inherit'] })

  const committed = readFileSync(path.join(root, workflow), 'utf8').replace(/\r\n/g, '\n')
  const patch = readFileSync(path.join(root, 'scripts/release-workflow.patch'), 'utf8').replace(/\r\n/g, '\n')
  execFileSync('git', ['apply', '-'], { cwd: scratch, input: patch, stdio: ['pipe', 'inherit', 'inherit'] })
  if (readFileSync(path.join(scratch, workflow), 'utf8').replace(/\r\n/g, '\n') !== committed) {
    throw new Error(`${workflow} differs from the regenerated workflow with the checked patch.`)
  }
  console.log(`${workflow} matches dist output with the checked release patch.`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
