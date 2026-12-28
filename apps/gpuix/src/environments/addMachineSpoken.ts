// Spoken results for the Add a machine dialog: setup steps, connecting, and waiting for approval
// land as plain labels and hints, so one polite live region names them with the machine pinned at
// submit. Failures already render as alerts and success already toasts, so both stay silent here.
export function addMachineSpoken({ name, phase, step }: {
  name: string | null
  phase: 'idle' | 'ssh' | 'connecting' | 'waiting'
  step?: string | null
}): string {
  if (!name || phase === 'idle') return ''
  if (phase === 'waiting') return `Waiting for approval on ${name}.`
  if (phase === 'connecting') return `Connecting to ${name}.`
  return step ? `Setting up ${name}. ${step}.` : `Setting up ${name}.`
}
