import type { EffortTierId } from './effortVisuals.ts'

// GPUIX tints each SVG's alpha mask at paint time.
const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" fill="#000">${body}</svg>`

const craters = svg(24, 24, '<circle cx="8" cy="7" r="3"/><circle cx="16" cy="9" r="1.6"/><circle cx="13" cy="17" r="3.6"/><circle cx="5" cy="14" r="1.4"/>')
const clouds = svg(24, 24, '<path d="M3 8Q9 11 19 5M2 12Q12 15 22 9M5 18Q11 20 21 14" stroke="#000" stroke-width="1.8" fill="none"/><ellipse cx="15" cy="12" rx="3" ry="1.6"/>')
const sun = svg(24, 24, '<path d="M3 13Q4 4 13 3Q7 6 9 9T3 13M12 18Q16 18 21 10Q20 19 12 21Z"/><circle cx="14" cy="8" r="2"/>')
const eclipse = svg(32, 32, '<g transform="rotate(-13 16 16)"><path d="M1 17Q5 16 8 14C11 4 21 4 24 14Q27 16 31 17L22 16C20 6 12 6 10 16ZM2 18Q16 19 30 18C24 21 22 18 20 21Q16 25 12 21C10 18 8 21 2 18Z"/></g>')

export const planets = {
  none: { light: '#eef4ff', shadow: '#535a78', detail: craters, ink: '#485274' },
  low: { light: '#bfffea', shadow: '#006253', detail: clouds, ink: '#effff6' },
  medium: { light: '#a6edff', shadow: '#163293', detail: clouds, ink: '#ecfbff' },
  high: { light: '#fff7a6', shadow: '#ff5912', detail: sun, ink: '#fff8cc' },
  xhigh: { light: '#0b1032', shadow: '#01000c', detail: eclipse, ink: '#cfffff' },
} satisfies Record<Exclude<EffortTierId, 'ultracode' | 'ultra' | 'persistent'>, { light: string; shadow: string; detail: string; ink: string }>

// The two arms rotate together. The outer star clusters drift more slowly than the core.
const arm = '<path d="M25 25C19 19 9 27 15 36C22 47 44 41 47 21C49 42 23 53 12 38C4 26 18 14 25 25Z"/><path d="M22 22C5 20 8 44 27 45C4 46 3 18 22 22" opacity=".65"/>'
const radial = (id: string, stops: string) => svg(50, 50,
  `<defs><radialGradient id="${id}">${stops.replaceAll('<stop ', '<stop stop-color="#000" ')}</radialGradient></defs><circle cx="25" cy="25" r="25" fill="url(#${id})"/>`)
export const universe = [
  { source: radial('space', '<stop offset=".45"/><stop offset=".73" stop-opacity=".92"/><stop offset="1" stop-opacity="0"/>'), color: '#170a46', periodMs: 0 },
  { source: svg(50, 50, arm), color: '#70dcff', periodMs: 4200 },
  { source: svg(50, 50, `<g transform="rotate(180 25 25)">${arm}</g>`), color: '#ff9fea', periodMs: 4200 },
  { source: svg(50, 50, '<path d="M11 5Q11 9 15 9Q11 9 11 13Q11 9 7 9Q11 9 11 5M39 33Q39 38 44 38Q39 38 39 43Q39 38 34 38Q39 38 39 33"/><circle cx="6" cy="19" r="1.2"/><circle cx="22" cy="3" r=".8"/><circle cx="36" cy="13" r="1"/><circle cx="42" cy="20" r=".9"/><circle cx="33" cy="28" r="1.1"/><circle cx="21" cy="37" r="1"/><circle cx="14" cy="42" r=".9"/><circle cx="29" cy="46" r="1.2"/><circle cx="8" cy="31" r=".7"/>'), color: '#fff7d6', periodMs: 7800 },
  { source: radial('core', '<stop offset=".12"/><stop offset=".24" stop-opacity=".68"/><stop offset=".56" stop-opacity="0"/>'), color: '#fff1cf', periodMs: 0 },
  { source: svg(50, 50, '<path d="M25 13Q25 25 37 25Q25 25 25 37Q25 25 13 25Q25 25 25 13"/>'), color: '#ffffff', periodMs: 0 },
]

export const halo = svg(30, 30, '<path d="M2 15A13 13 0 0 1 13 2M28 15A13 13 0 0 1 17 28" stroke="#000" stroke-width="1" opacity=".65" fill="none"/><circle cx="21" cy="3.5" r="1.6"/><circle cx="8" cy="26" r="1"/>')

// Extra tile beyond the viewport keeps the last frame identical to the first.
const strip = (tile: string) => svg(480, 32, [0, 96, 192, 288, 384].map(x => `<g transform="translate(${x} 0)">${tile}</g>`).join(''))
const stars = strip('<path d="M19 5Q19 9 23 9Q19 9 19 13Q19 9 15 9Q19 9 19 5M69 17Q69 22 74 22Q69 22 69 27Q69 22 64 22Q69 22 69 17"/><circle cx="5" cy="19" r="1"/><circle cx="30" cy="22" r=".8"/><circle cx="42" cy="12" r="1.2"/><circle cx="53" cy="24" r=".7"/><circle cx="76" cy="7" r=".9"/><circle cx="89" cy="14" r=".7"/>')
const dust = strip('<path d="M5 10h1m4 13h2M28 13h2m8 5h1m15-9h1m7 2h2m12 7h1m6 7h2" stroke="#000" stroke-linecap="round" stroke-width="1.5"/>')
const meteors = strip('<path d="M2 9L34 18 32 20ZM44 7L61 11 59 13ZM57 17L91 23 89 25Z"/><circle cx="33" cy="19" r="1.8"/><circle cx="90" cy="24" r="1.4"/>')
const lens = strip('<path d="M0 16C17 16 14 7 33 7S53 16 74 16H96M0 16C25 16 27 24 43 24S62 16 84 16H96" stroke="#000" stroke-width="1.1" fill="none"/><path d="M0 16Q48 13 96 16Q48 19 0 16" opacity=".55"/>')
const nebula = strip('<path d="M0 16C24 16 26 4 47 8S69 16 96 16C61 16 54 29 36 24S19 16 0 16Z" opacity=".26"/><path d="M0 16C30 16 39 29 59 22S83 16 96 16" stroke="#000" stroke-width="1.2" opacity=".5" fill="none"/><circle cx="21" cy="9" r="1"/><circle cx="40" cy="14" r=".8"/><circle cx="59" cy="9" r="1.4"/><circle cx="81" cy="24" r="1"/>')

export interface SkyLayerStyle {
  source: string
  color: string
  seconds: number
  x: number
  opacity: number
}

const aurora = strip('<path d="M0 16C19 16 24 4 42 5S69 16 96 16C72 16 65 10 43 12S19 21 0 16Z" opacity=".6"/><path d="M0 16C18 16 31 27 55 26S78 16 96 16C72 16 61 22 47 21S18 13 0 16Z" opacity=".35"/><path d="M0 16C28 16 21 7 48 8S67 16 96 16" stroke="#000" stroke-width="1" fill="none"/>')
// UltraCode's aura sits behind the effort fill, so the planet and its trail stay readable.
// It is slow and starless: the fill already carries the stars, and the rim carries the mode.
export const ultraSky: SkyLayerStyle[] = [
  { source: aurora, color: '#74faff', seconds: 5.2, x: 96, opacity: 0.84 },
  { source: nebula, color: '#ff89f4', seconds: 4.1, x: -96, opacity: 0.95 },
]
/** Resting opacity of the aura after its activation surge settles. */
export const ULTRA_AURA_REST = 0.24
/** Static frame of the aura that flares on activation, then fades away. */
export const ultraSurge = { source: aurora, color: '#c9fbff' }

const drift = [
  { source: dust, color: '#ccefff', seconds: 5, x: 96, opacity: 0.5 },
  { source: stars, color: '#ffffff', seconds: 3.4, x: -96, opacity: 0.9 },
]
export const trails = {
  none: drift, low: drift, medium: drift,
  ultra: [
    { source: aurora, color: '#ffb37a', seconds: 1.45, x: 96, opacity: 0.85 },
    { source: meteors, color: '#fff3ab', seconds: 1.1, x: 96, opacity: 1 },
    { source: stars, color: '#ffe5fa', seconds: 1.9, x: -96, opacity: 1 },
  ],
  persistent: [
    { source: aurora, color: '#a5fdf0', seconds: 2.4, x: 96, opacity: 0.9 },
    { source: lens, color: '#a2ff87', seconds: 1.9, x: -96, opacity: 0.9 },
    { source: stars, color: '#efffff', seconds: 1.3, x: 96, opacity: 1 },
  ],
  high: [drift[1]!, { source: meteors, color: '#fff3b5', seconds: 1.45, x: 96, opacity: 0.9 }],
  xhigh: [
    { source: lens, color: '#56dfff', seconds: 2.5, x: 96, opacity: 0.8 },
    { source: stars, color: '#edffff', seconds: 1.6, x: -96, opacity: 1 },
  ],
  ultracode: [
    { source: nebula, color: '#ff99ea', seconds: 2.6, x: 96, opacity: 0.85 },
    { source: meteors, color: '#ffcfef', seconds: 1.8, x: 96, opacity: 0.7 },
    { source: stars, color: '#fff7cf', seconds: 1.35, x: -96, opacity: 1 },
  ],
} satisfies Record<EffortTierId, SkyLayerStyle[]>
