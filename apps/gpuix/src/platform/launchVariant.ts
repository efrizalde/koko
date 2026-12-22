import { spawnSync } from 'node:child_process'

/** The appearance the app launches in, before the live system poll reports its first value. */
function launchAppearance(): 'dark' | 'light' {
  const forced = process.env.KOKO_APPEARANCE
  if (forced === 'dark' || forced === 'light') return forced
  if (process.platform !== 'darwin') {
    const result = spawnSync('gsettings', ['get', 'org.gnome.desktop.interface', 'color-scheme'], { encoding: 'utf8' })
    return result.stdout?.trim().includes("'prefer-dark'") ? 'dark' : 'light'
  }
  const result = spawnSync('defaults', ['read', '-g', 'AppleInterfaceStyle'], { encoding: 'utf8' })
  return result.stdout?.trim() === 'Dark' ? 'dark' : 'light'
}

export const LAUNCH_VARIANT = launchAppearance()
