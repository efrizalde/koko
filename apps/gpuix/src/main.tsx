// Koko on GPUIX: the desktop client's look, painted by Zed's GPUI instead of
// a web view. Run with `pnpm dev` (hot reload) or `pnpm start`.
// A whitespace-only Windows `TMP` is pointed at a validated custom `TEMP` before anything reads
// the temp folder (`platform/tempEnv.ts`); every other shape is left exactly as found.
import './platform/tempEnv.ts'
// A pending factory reset erases Koko's folders before anything below opens them (`shell/factoryReset.ts`).
import './shell/factoryReset.ts'
// Must stay the first import: it picks the native module before @gpuix loads.
import { errorMessage } from '../../../packages/koko-client/src/problem.ts'
import './native/local-build.ts'
import { startupMark } from './perf/startup.ts'
import { fstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { render, useGpuixRequired } from '@gpuix/react'
import { useEffect, useState, type ReactNode } from 'react'
import { onWindowKeyDown, onWindowKeyUp } from './nav/keys.ts'
import { clearQuoteSelection, noteWindowSelectionChange } from './transcript/quoteSelection.ts'
import { installSelectionKeys } from './transcript/selectionActions.ts'
import { markUserInput } from './platform/userInput.ts'
import { appearance } from './settings/appearance.ts'
import { connect } from './state.ts'
import { prepareLocalDaemonStartup } from './shell/environment.ts'
import { startSplitView } from './split/store.ts'
import { ThemeProvider, VARIANT } from './ui.tsx'
import { startPerfProbe } from './perf/probe.ts'
import { startPickHub } from './pick/hub.ts'
import { getAccessibilityDisplay } from './platform/material.ts'
import { resolveScope, type ThemeVariant } from './platform/translucency.ts'
import { backingFor, installWindowMaterial, nativeBackground } from './shell/windowMaterial.ts'
import { recordFirstInstall } from './platform/whatsNew.ts'
import { startAppUpdateChecks } from './platform/update.ts'
import { installFrameSource } from './native/frame.ts'
import { handbackOnFocus, installFocusHandback } from './native/focusHandback.ts'
import { focusAppWindow, hasSavedFrame, installWindowFrame, startWindowShell } from './shell/window.ts'
import { installShowWindowShortcut } from './shell/globalShortcut.ts'
import { savedFrameOptions, startWindowChrome } from './shell/windowChrome.ts'
import { BASE_MIN_SIZE, installUiZoom, launchWindowOptions } from './shell/uiZoom.ts'
import { onSiblingPanelWidth, onSiblingUiZoom, tellOtherWindowsPanelWidth, tellOtherWindowsUiZoom } from './windows/registry.ts'
import { installSharedPanelWidthSiblings } from './dock/sharedWidth.ts'
import { onWindowStateChange } from './native/windowState.ts'
import { startEnvironmentWindow } from './windows/window.ts'
import { installCrashRecorder } from './shell/crash.ts'
import { installRuntimeSafetyNet } from './shell/errors.ts'
import { startMemoryLog } from './perf/memoryLog.ts'
import { setOsHost } from './platform/os.ts'
import { attachNotificationHost, setEarlyAppIdentity } from './native/notifications.ts'
import { installUiFont } from './platform/fonts.ts'

// The terminal draws xterm's weights (300 text, 500 bold); italics are their own family until GPUIX styles take `fontStyle`.
const FONTS = ['CalSans-Regular.ttf', 'JetBrainsMono-Regular.ttf', 'JetBrainsMono-Light.ttf', 'JetBrainsMono-Medium.ttf', 'JetBrainsMono-LightItalic.ttf', 'JetBrainsMono-MediumItalic.ttf']

function Fonts({ children }: { children: ReactNode }) {
  const renderer = useGpuixRequired()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    startupMark('fonts-start')
    // Windows and Linux use the addon's clipboard, open and picker bindings when it has them (`platform/os.ts`).
    setOsHost(renderer)
    // Windows and Linux post system notifications through the same renderer (`native/notifications.ts`).
    attachNotificationHost(renderer)
    installFrameSource(renderer)
    // Focus that GPUIX moves takes the keyboard back from a clicked web document (`native/focusHandback.ts`).
    installFocusHandback(renderer)
    // Point for me: the picker in the Preview and visuals, and ⌥-click anchors (`pick/hub.ts`).
    startPickHub()
    // `registerFont` landed after @gpuix/native 0.10.0; until then the UI
    // falls back to installed fonts (SF Pro, Menlo).
    const register = (renderer as { registerFont?: (bytes: Uint8Array) => void }).registerFont
    for (const file of register ? FONTS : []) {
      try {
        register!.call(renderer, readFileSync(new URL(`./assets/fonts/${file}`, import.meta.url)))
      } catch (error) {
        console.error(`[fonts] ${file}:`, error)
      }
    }
    // Off macOS the system UI font is a variable face, so the kit's weights land on its `wght` axis (`platform/fonts.ts`).
    installUiFont(renderer)
    startupMark('fonts-ready')
    setReady(true)
    startPerfProbe(renderer)
    startWindowShell(renderer)
    // The system-wide show-window chord (#741), when the person has bound one: raise this window,
    // restoring it if minimized, and leave focus where it was.
    installShowWindowShortcut(() => focusAppWindow(renderer))
    // Interface size (#292): the display it must fit, the View menu, and a size another window saved (`shell/uiZoom.ts`).
    installUiZoom(renderer, onWindowStateChange, { tell: tellOtherWindowsUiZoom, listen: onSiblingUiZoom })
    // Shared panel width (#1116): a resize or toggle in another window applies here without reopening.
    installSharedPanelWidthSiblings({ tell: tellOtherWindowsPanelWidth, listen: onSiblingPanelWidth }, onWindowStateChange)
    // Windows and Linux: the title bar's window state, the OS theme and motion, the saved frame (`shell/windowChrome.ts`).
    startWindowChrome(renderer)
    // One window per environment across processes; the title names the environment (`windows/`).
    startEnvironmentWindow(renderer)
    // Debug: minimize after launch to check that hidden windows stop their loops.
    if (process.env.KOKO_DEBUG_MINIMIZE) setTimeout(() => renderer.minimizeWindow?.(), Number(process.env.KOKO_DEBUG_MINIMIZE))
  }, [renderer])
  return ready ? children : null
}

startupMark('modules-ready')
// Before anything that can throw fatally: a main-thread crash writes the crash file the next start offers to report
// (`shell/crash.ts`). The safety net below takes over recording once it is installed.
installCrashRecorder()
// The notification identity (the Windows AppUserModelID) goes to the addon before any window exists, in this process and in
// every environment window's, which starts here too: the taskbar groups a window by the id it was created under.
setEarlyAppIdentity()
// KOKO_GPUIX_SMOKE=1 (the installer check, `packaging/windows/verify-install.ps1`): prove that a packaged build
// loads its native addon with every DLL it needs and imports its whole module graph and resources, then exit before
// a window, daemon or network connection exists. A failure is written to KOKO_GPUIX_SMOKE_OUT (a GUI build has no console).
if (process.env.KOKO_GPUIX_SMOKE === '1') {
  const out = process.env.KOKO_GPUIX_SMOKE_OUT
  try {
    const addon = process.env.NAPI_RS_NATIVE_LIBRARY_PATH
    if (!addon) throw Error('No patched native addon is set (NAPI_RS_NATIVE_LIBRARY_PATH)')
    createRequire(import.meta.url)(addon)
    await import('./App.tsx')
    readFileSync(new URL(`./assets/fonts/${FONTS[0]}`, import.meta.url))
    // Importing the app doesn't start the lazy workers or load their packaged dependencies.
    if (process.platform === 'win32') {
      const math = await import('./transcript/math.ts')
      const mermaid = await import('./transcript/mermaid.ts')
      try {
        if (!await math.renderMath('\\frac{a+b}{c}', '#27272a', 18)) throw Error('MathJax worker failed')
        if (!await mermaid.renderMermaid('graph TD\nA-->B', true)) throw Error('Mermaid worker failed')
      } finally {
        math.releaseMath()
        mermaid.releaseMermaid()
      }
    }
    if (out) writeFileSync(out, 'ok')
  } catch (error) {
    if (out) writeFileSync(out, error instanceof Error ? error.stack ?? errorMessage(error) : errorMessage(error))
    process.exit(1)
  }
  process.exit(0)
}
// A cold local start begins its login-shell PATH lookup now, before the window is created, so it runs during
// window setup instead of after it; the startup lock and authenticated probes still decide who launches (#530).
prepareLocalDaemonStartup()
recordFirstInstall()
// Restore selection before the socket opens, so its content can hydrate while
// the workspace modules and native window initialize.
startSplitView()
connect()
// Packaged builds check the release feed 15 s after launch, then every 6 h (`platform/update.ts`).
startAppUpdateChecks()
// A line a minute in `memory.jsonl` (`perf/memoryLog.ts`), so a footprint spike can be traced afterwards.
startMemoryLog()
// React's development build adds a `performance.measure` entry for every component it renders, and Bun keeps them
// all: live turns grew a session by 40–150 MB each (`perf/memlog/README.md`). Packaged builds use production React
// (`scripts/package-app.ts`); a development run clears the entries every 10 s. Nothing in the app reads them.
if (process.env.NODE_ENV !== 'production') setInterval(() => { performance.clearMeasures(); performance.clearMarks() }, 10_000).unref()

// Resolve the endpoint and start the socket while Bun loads the workspace's
// page/editor modules. The first render still uses the complete App and fonts.
const { App } = await import('./App.tsx')
startupMark('workspace-module-ready')

// The launch backing, from the saved material of the variant the window opens in (`shell/windowMaterial.ts`).
const launchVariant: ThemeVariant = process.env.KOKO_APPEARANCE === 'light' || process.env.KOKO_APPEARANCE === 'dark' || appearance().theme === 'system' ? VARIANT : (appearance().theme as ThemeVariant)
const launchMaterial = appearance().window[launchVariant]
const launchBacking = backingFor(launchMaterial, resolveScope(launchMaterial, getAccessibilityDisplay()))

startupMark('render-start')
// Before `render`, so a throw from a timer or promise degrades to a toast instead of GPUIX's full-window error screen.
installRuntimeSafetyNet()
// The real window receives `onSelectionChange`, so treat initial window selection as empty until native reports one.
noteWindowSelectionChange(false)
render(
  <ThemeProvider>
    <Fonts>
      <App />
    </Fonts>
  </ThemeProvider>,
  {
    title: 'Koko',
    appName: 'Koko',
    // Match dev.koko.gpuix.desktop for grouping and compositor rules (including Blur my Shell).
    ...(process.platform === 'linux' ? { appId: 'dev.koko.gpuix' } : {}),
    // `KOKO_WINDOW_SIZE=WxH` lets the pair tool match a real Tauri window's size.
    width: Number(process.env.KOKO_WINDOW_SIZE?.split('x')[0]) || 1280,
    height: Number(process.env.KOKO_WINDOW_SIZE?.split('x')[1]) || 820,
    titlebarTransparent: true,
    // Opaque for Solid, an accessibility override or `KOKO_OPAQUE`; else the native vibrancy (Blur Auto) or a
    // transparent window with the adjustable desktop blur behind it (`shell/windowMaterial.ts`). Windows 11: Clear, Mica or
    // Acrylic; Linux uses the compositor capability, and Windows 10 stays opaque.
    windowBackground: nativeBackground(launchBacking),
    ...(process.env.KOKO_PERF_PROBE === '1' ? { debugFrameOverlay: 'minimal' as const } : {}),
    // The window opens already zoomed with the 100 % minimum (900×600); `installUiZoom` grows it to the size that fits the
    // display (`shell/uiZoom.ts`). The traffic lights stay centred on the zoomed title bar.
    ...launchWindowOptions(),
    // Windows and Linux reopen the saved frame here (macOS restores AppKit's frame after the window opens).
    ...(process.env.KOKO_WINDOW_SIZE ? {} : savedFrameOptions(BASE_MIN_SIZE)),
    // Linux: Koko draws the title bar, its buttons and the resize edges (`nav/WindowControls.tsx`). X11 without a
    // compositing manager falls back to the window manager's frame.
    ...(process.platform === 'linux' && process.env.KOKO_WINDOW_DECORATIONS !== 'server' ? { windowDecorations: 'client' } : {}),
    // An agent checking its own work must not take the keyboard from the user.
    focus: process.env.GPUIX_BACKGROUND !== '1',
    // A saved frame is restored before the window is shown (`shell/window.ts`).
    show: !hasSavedFrame(),
    // Window shortcuts (⌘N, ⌘B, ⌘K, ⌘[ ⌘], ⌘↑, ⌘,): `nav/keys.ts`.
    onKeyDown: (event) => { markUserInput(); onWindowKeyDown(event) },
    // The recent-thread switcher's hold release, where no modifier reader exists (#553).
    onKeyUp: (event) => { onWindowKeyUp(event) },
    // A collapsed text selection takes its selection toolbar with it (`transcript/quoteSelection.ts`).
    onSelectionChange: (event) => {
      noteWindowSelectionChange(!!event.value)
      if (!event.value) clearQuoteSelection()
    },
    onEvent: handbackOnFocus,
  },
)
startupMark('render-returned')

// The selection commands' keys (#290): bound chords shadow built-ins only while a selection toolbar shows.
installSelectionKeys()

// Put the window back where it was (size and position are saved as it moves).
installWindowFrame()

// GPUI's blur is colourless; give it the desktop's vibrancy material, or set the adjustable desktop blur.
installWindowMaterial(launchBacking, launchVariant)

// Automation drives the app over a stdin pipe (`@gpuix/react/automation`). If the
// driving script dies without `close()`, the pipe ends: quit instead of
// lingering as an orphaned window.
if (process.env.GPUIX_BACKGROUND === '1' && isPipe(0)) {
  process.stdin.on('end', () => process.exit(0))
  process.stdin.on('close', () => process.exit(0))
}

function isPipe(fd: number): boolean {
  try {
    // Bun and Node spawn pipes as socket pairs on macOS; a shell pipe is a FIFO.
    const stat = fstatSync(fd)
    return stat.isFIFO() || stat.isSocket()
  } catch {
    return false
  }
}
