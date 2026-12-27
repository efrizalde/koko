// This process's window in the window registry, and its title: "<machine> · Koko", the machine the user is at,
// prefixed with the open thread's status while that opt-in is on (`shell/windowTitle.ts`).
import type { NativeRenderer } from '@gpuix/react'
import { activeEnvironment } from '../shell/environment.ts'
import { focusAppWindow } from '../shell/window.ts'
import { startWindowTitleStatus } from '../shell/windowTitle.ts'
import { startWindowRegistry } from './registry.ts'

let started = false
export function startEnvironmentWindow(renderer: NativeRenderer) {
  if (started) return
  started = true
  startWindowTitleStatus(
    (title) => { try { (renderer as { setWindowTitle?: (title: string) => void }).setWindowTitle?.(title) } catch { /* keeps the last title */ } },
    () => activeEnvironment().name,
  )
  startWindowRegistry({ name: () => activeEnvironment().name, focus: () => focusAppWindow(renderer) })
}
