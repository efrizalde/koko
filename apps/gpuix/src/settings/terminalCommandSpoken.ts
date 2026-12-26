import type { CliAction } from './cliProblem.ts'

export type TerminalCommandState = {
  checking: boolean
  busy: CliAction | null
  /** The description and note lines the row shows, in order. */
  lines: string[]
}

const BUSY: Record<CliAction, string> = {
  install: 'Installing the koko command.',
  uninstall: 'Uninstalling the koko command.',
  remove: 'Removing the older koko command.',
}

/**
 * Spoken summary for the Terminal command row. Its status lines and
 * busy buttons are plain text with no live role, so the announcer is
 * their single spoken source. A failed action keeps its toast; the
 * settled line returning beside it names the state still on screen.
 */
export function terminalCommandSpoken({ checking, busy, lines }: TerminalCommandState): string {
  if (busy) return BUSY[busy]
  if (checking) return 'Checking the terminal command.'
  const spoken = lines.filter(Boolean).map(line => /[.!?]$/.test(line) ? line : `${line}.`)
  return spoken.length ? `Terminal command ready. ${spoken.join(' ')}` : 'Terminal command ready.'
}
