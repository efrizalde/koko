// What a screen reader hears in the Export thread dialog
// (`ExportThread.tsx`). Preparing and the built file land as plain
// labels, and Save only swaps its button to a busy state, so each
// speaks here. The ready line names the file and the same summary the
// dialog renders. A failed build stays silent here: the problem alert
// in the dialog is its single spoken source. A failed save keeps its
// error toast, and the ready line returning beside it names the export
// still on screen.
export type ExportThreadState =
  | { state: 'preparing' }
  | { state: 'failed' }
  | { state: 'ready'; fileName: string; summary: string }
  | { state: 'saving'; fileName: string }

export function exportThreadSpoken(input: ExportThreadState): string {
  if (input.state === 'failed') return ''
  if (input.state === 'preparing') return 'Preparing export.'
  if (input.state === 'saving') return `Saving ${input.fileName}.`
  return `Export ready. ${input.fileName}. ${input.summary}.`
}
