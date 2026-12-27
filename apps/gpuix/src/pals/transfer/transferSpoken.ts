export type PalTransferAction =
  | { kind: 'export' | 'install' | 'update'; name: string }
  | { kind: 'move'; name: string; targetId: string; targetName: string }

export function palTransferSpoken(action: PalTransferAction | null): string {
  if (!action) return ''
  if (action.kind === 'export') return `Exporting ${action.name}.`
  if (action.kind === 'install') return `Installing ${action.name}.`
  if (action.kind === 'update') return `Updating ${action.name}.`
  if (action.kind === 'move') return `Moving ${action.name} to ${action.targetName}.`
  return ''
}
