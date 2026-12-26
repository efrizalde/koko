// What a screen reader hears while the avatar picker reads an image.
// The upload button spinner is silent, success only swaps the preview,
// and failure appears as plain text, so each result speaks here once.
// Idle stays quiet. A result belongs to the avatar identity epoch that
// started the read, so an external avatar change cannot leave a stale line
// behind, even when the shown identity later returns to its starting value.
export interface AvatarPickerIdentity {
  value: string
  epoch: number
}

export function advanceAvatarPickerIdentity(current: AvatarPickerIdentity, value: string): AvatarPickerIdentity {
  return current.value === value ? current : { value, epoch: current.epoch + 1 }
}

export function avatarPickerIdentityKey(identity: AvatarPickerIdentity): string {
  return JSON.stringify([identity.epoch, identity.value])
}

export interface AvatarPickerResult {
  error: { message: string; identity: string } | null
  picked: { name: string; preview: string } | null
}

export function avatarPickerCurrentResult(result: AvatarPickerResult, identity: string, image: string | null): { error: string; pickedName: string | null } {
  return {
    error: result.error?.identity === identity ? result.error.message : '',
    pickedName: result.picked && result.picked.preview === image ? result.picked.name : null,
  }
}

export function avatarPickerSpoken(state: { busy: boolean; error: string; pickedName: string | null }): string {
  if (state.error) return state.error
  if (state.busy) return 'Reading avatar image.'
  if (state.pickedName) return `Avatar image ready: ${state.pickedName}.`
  return ''
}
