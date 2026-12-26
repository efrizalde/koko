export type AddMachineCodeAction = 'add' | 'show' | null

export function addMachineCodeSpoken(action: AddMachineCodeAction, error: string, shown: { code: string; endpoints: string[] } | null): string {
  const failure = error.trim()
  if (failure) return /[.!?]$/.test(failure) ? failure : `${failure}.`
  if (action === 'add') return 'Adding the machine.'
  if (action === 'show') return 'Making a code for this machine.'
  if (!shown) return ''
  const address = shown.endpoints.length ? `Address: ${shown.endpoints.join(', ')}.` : 'No reachable address yet.'
  return `Code for this machine: ${shown.code}. ${address} The code works for ten minutes.`
}
