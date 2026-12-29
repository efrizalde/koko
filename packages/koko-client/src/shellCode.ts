import { stripAnsi } from './terminalText.ts'

// Shell fenced code blocks that may run in a thread terminal (#254), shared by desktop and mobile.
//
// Only POSIX-style shell tags qualify. `console` is excluded on purpose: those blocks mix prompts and
// output, so the text is not a command. `fish`, `powershell`, and `cmd` are excluded because the thread
// terminal runs the machine's default shell, which may not speak them.
const SHELL_LANGUAGES = new Set(['sh', 'bash', 'zsh', 'shell', 'shellscript'])

/** Whether a fence language tag names a shell whose text can run verbatim in the thread's terminal. */
export function isShellLanguage(language?: string): boolean {
  if (!language) return false
  const tag = language.trim().toLowerCase().split(/\s+/)[0] ?? ''
  return SHELL_LANGUAGES.has(tag)
}

/** The fence body with a trailing newline: what a terminal receives so the last line runs. Nothing else changes. */
export function terminalInputText(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`
}

/**
 * A suggested command safe to type at a prompt without running it (#104): one
 * editable line, or null when there is nothing safe to insert. Multi-line text
 * is refused rather than joined (joining would silently change what the lines
 * mean, and a raw newline at a prompt runs), escape and control characters are
 * stripped so model output cannot drive the terminal, and no trailing newline
 * is ever added: the person reviews, edits, and presses Enter themselves.
 */
export function suggestedCommandText(text: string): string | null {
  const line = text.replace(/\r\n|\r/g, '\n').replace(/\n+$/, '')
  if (!line.trim() || line.includes('\n')) return null
  const clean = stripAnsi(line).replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim()
  return clean || null
}

/**
 * More than one command line (a trailing line break alone does not make a
 * block multi-line). A carriage return counts as a line break: a terminal
 * reads it as Enter, so `ls\rrm x` runs two commands and must ask first,
 * the same way suggestedCommandText already refuses it as multi-line.
 */
export function isMultiLineCommand(text: string): boolean {
  return text.replace(/\r\n|\r/g, '\n').replace(/\n+$/, '').includes('\n')
}
