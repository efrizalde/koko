// The desktop renders its glyphs from the Hugeicons free set at a 2.25 stroke
// (`apps/desktop/src/lib/kit/icons.tsx`). GPUIX paints a monochrome `<svg>` from
// raw source and tints it with `style.color`, so each glyph is serialized once
// with a black stroke and the same widths.
import {
  Alert02Icon,
  Analytics01Icon,
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp02Icon,
  CancelCircleIcon,
  Clock01Icon,
  ComputerRemoveIcon,
  Copy01Icon,
  Download04Icon,
  Folder01Icon,
  FolderOpenIcon,
  HammerIcon,
  Home01Icon,
  LaptopIcon,
  LockIcon,
  MoreHorizontalIcon,
  Note01Icon,
  Notification03Icon,
  PencilEdit02Icon,
  PinIcon,
  PlusSignIcon,
  Search01Icon,
  Settings01Icon,
  ShieldIcon,
  SidebarLeftIcon,
  SidebarRightIcon,
  AppWindowMacIcon,
  Task01Icon,
  Tick02Icon,
  GitPullRequestIcon,
  Robot01Icon,
  CheckListIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  SidebarLeft01Icon,
  CommandLineIcon,
  File01Icon,
  Edit02Icon,
  Globe02Icon,
  UserGroupIcon,
} from '@hugeicons/core-free-icons'
import type { StyleDesc } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'

type IconData = readonly (readonly [string, Record<string, unknown>])[]

const STROKE = 2.25
const FOLDER_STROKE = 2

function kebab(name: string) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
}

function toSvg(icon: IconData, strokeWidth: number): string {
  const body = icon
    .map(([tag, attrs]) => {
      const out: string[] = []
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'key') continue
        if (k === 'stroke' || k === 'strokeWidth') continue
        if (k === 'fill' && v !== 'none') {
          out.push(`fill="#000"`)
          continue
        }
        out.push(`${kebab(k)}="${String(v)}"`)
      }
      out.push(`stroke="#000"`, `stroke-width="${strokeWidth}"`)
      return `<${tag} ${out.join(' ')}/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">${body}</svg>`
}

/** Serialize a Hugeicons glyph at the kit stroke (2.25; folders 2, send 2). */
export const glyph = (icon: unknown, stroke = STROKE) => toSvg(icon as IconData, stroke)

/** Solid variant, like `hugeGlyphFilled`: paths filled, no stroke override. */
export function filled(icon: unknown): string {
  return toSvg(icon as IconData, 0).replace(/ stroke-width="0"/g, '').replace(/fill="none"\/>/g, 'fill="#000"/>').replace(/<(path|circle|rect)((?:(?!fill=)[^>])*)\/>/g, '<$1$2 fill="#000"/>')
}

export const ICONS = {
  home: glyph(Home01Icon),
  note: glyph(Note01Icon),
  tasks: glyph(Task01Icon),
  pullRequest: glyph(GitPullRequestIcon),
  usage: glyph(Analytics01Icon),
  settings: glyph(Settings01Icon),
  search: glyph(Search01Icon),
  bell: glyph(Notification03Icon),
  laptop: glyph(LaptopIcon),
  compose: glyph(PencilEdit02Icon),
  clock: glyph(Clock01Icon),
  folder: glyph(Folder01Icon, FOLDER_STROKE),
  folderOpen: glyph(FolderOpenIcon, FOLDER_STROKE),
  chevronDown: glyph(ChevronDownIcon),
  chevronRight: glyph(ChevronRightIcon),
  arrowLeft: glyph(ArrowLeft01Icon),
  arrowRight: glyph(ArrowRight01Icon),
  arrowDown: glyph(ArrowDown01Icon),
  send: glyph(ArrowUp02Icon, 2.2),
  plus: glyph(PlusSignIcon),
  shield: glyph(ShieldIcon),
  handoff: glyph(ArrowDataTransferHorizontalIcon),
  ellipsis: glyph(MoreHorizontalIcon),
  panelLeft: glyph(SidebarLeftIcon),
  panelRight: glyph(SidebarRightIcon),
  window: glyph(AppWindowMacIcon),
  pin: glyph(PinIcon),
  copy: glyph(Copy01Icon),
  hammer: glyph(HammerIcon),
  bot: glyph(Robot01Icon),
  checklist: glyph(CheckListIcon),
  layoutSidebar: glyph(SidebarLeft01Icon),
  console: glyph(CommandLineIcon),
  file: glyph(File01Icon),
  edit: glyph(Edit02Icon),
  globe: glyph(Globe02Icon),
  users: glyph(UserGroupIcon),
  alert: glyph(Alert02Icon),
  lock: glyph(LockIcon),
  offline: glyph(ComputerRemoveIcon),
  failed: glyph(CancelCircleIcon),
  download: glyph(Download04Icon),
  check: glyph(Tick02Icon),
  pinFilled: filled(PinIcon),
} as const

export type IconName = keyof typeof ICONS

/** The amber "waiting on you" dot (sidebar pending rows, tray, activity): amber-500, dark amber-300 at 90%. */
export const attentionDotColor = (variant: 'dark' | 'light') => (variant === 'dark' ? 'rgba(255, 210, 48, 0.9)' : '#fe9a00')

/**
 * The small amber attention dot that marks "needs you" in place of a glyph.
 * Bare, it is the 6px dot itself; `slot` centers it in a square glyph column
 * so rows keep their alignment when it swaps with a 14px icon.
 */
export function AttentionDot({ variant, slot, testId }: { variant: 'dark' | 'light'; slot?: number; testId?: string }) {
  const dot = <div testId={testId} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: attentionDotColor(variant), flexShrink: 0 }} />
  if (!slot) return dot
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: slot, height: slot, flexShrink: 0 }}>{dot}</div>
}

/** A kit glyph by name, or any monochrome SVG `source` (see `glyph`). */
export function Icon({ name, source, size = 16, color, style, paintTransform }: { name?: IconName; source?: string; size?: number; color: string; style?: StyleDesc; paintTransform?: PaintTransformProps }) {
  return (
    <svg
      source={source ?? ICONS[name!]}
      paintTransform={paintTransform}
      style={{ width: size, height: size, flexShrink: 0, color, ...style }}
    />
  )
}
