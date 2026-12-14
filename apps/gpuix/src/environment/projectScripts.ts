export const PROJECT_SCRIPTS_FILE = 'kk.json'

export interface ProjectScript {
  id: string
  name: string
  command: string
}

// The PTY interprets control bytes as keystrokes. A saved command must read the way it will run.
export function scriptIssue(name: string, command: string): string | undefined {
  if (!name.trim() || !command.trim()) return 'Enter a name and a command.'
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name + command)) {
    return 'Use one line without control characters.'
  }
}

export function readProjectScripts(content: string): Omit<ProjectScript, 'id'>[] {
  const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/, ''))
  if (!parsed || typeof parsed !== 'object' || !('scripts' in parsed) || !Array.isArray(parsed.scripts) || !parsed.scripts.length) {
    throw new Error(`No scripts found in ${PROJECT_SCRIPTS_FILE}.`)
  }
  return parsed.scripts.map((script, index) => {
    if (typeof script?.name !== 'string' || typeof script?.command !== 'string' || scriptIssue(script.name, script.command)) {
      throw new Error(`Script ${index + 1} needs a name and a single-line command.`)
    }
    return { name: script.name.trim(), command: script.command }
  })
}
