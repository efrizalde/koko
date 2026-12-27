// Spoken line for icon pack downloads in Settings, Appearance, Icons.
// The row subtitle and progress bar are plain visuals with no live
// role, so starting a download or update announced nothing. Percent
// and byte counts stay out, so progress ticks cannot re-announce.
// Finishing, failing, and deleting keep their toasts as the single
// spoken source, so the settled state here is silent.
export function iconPacksSpoken(
  active: readonly { name: string; updating: boolean }[],
): string {
  return active
    .map(pack => `${pack.updating ? 'Updating' : 'Downloading'} ${pack.name} icons.`)
    .join(' ')
}
