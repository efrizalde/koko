// What a screen reader hears from the machine picker. Picking a machine
// moves the chip label, which the trigger already names, so success stays
// silent here. The failure line under the chip is plain text with no live
// region of its own, so it speaks word for word.
export function machinePickerSpoken(errorLine: string): string {
  return errorLine
}
