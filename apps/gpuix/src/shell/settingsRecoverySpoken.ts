// What a screen reader hears on the unavailable startup surface
// (`Connection.tsx` `Unavailable`). The card mounts with its words and its
// settled lines are plain labels, so one polite live region in the card
// speaks them. The busy spinner is decorative beside it.
export type SettingsRecoverySpokenState =
  | { phase: 'unavailable' }
  | { phase: 'idle'; reason: string }
  | { phase: 'confirming' }
  | { phase: 'busy' }
  | { phase: 'failed'; error: string }
  | { phase: 'done'; backup: string }

export function settingsRecoverySpoken(state: SettingsRecoverySpokenState): string {
  switch (state.phase) {
    case 'unavailable':
      return 'This environment is unavailable. Reconnect or choose another machine.'
    case 'idle':
      return `Koko cannot start: settings file rejected. ${state.reason}`
    case 'confirming':
      return 'Move the rejected file aside as a timestamped backup and start with default settings? The backup keeps the rejected file unchanged so you can restore or diff it. Provider sign-ins and this machine’s identity are stored separately and are not touched.'
    case 'busy':
      return 'Backing up the rejected settings and writing default settings.'
    case 'failed':
      return state.error
    case 'done':
      return `Moved the rejected settings to ${state.backup} and wrote default settings. Restore the backup by copying it back over settings.json.`
  }
}
