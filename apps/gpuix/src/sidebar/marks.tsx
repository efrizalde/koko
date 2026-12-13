import { HierarchySquare03Icon } from '@hugeicons/core-free-icons'
import { useEffect, useState } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { isGroupProject } from '../../../../packages/koko-client/src/groups.ts'
import { opaqueColor, replyFavicon, type LinkMetadata } from '../../../../packages/koko-client/src/linkIcons.ts'
import type { Project } from '../../../../packages/koko-client/src/types.ts'
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { projectClientOrNull, useProjectLive } from '../state.ts'
import { ink, useTheme } from '../ui.tsx'

export const coordinatorIcon = { source: glyph(HierarchySquare03Icon, 2), size: 14 } as const
export const markSlot = { display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 } as const
export const iconGap = 4
export const rowIndent = (level: number) => 8 + level * 20

export function CoordinatorMark() {
  const t = useTheme()
  return <Icon {...coordinatorIcon} color={ink(t, 0.76)} />
}

// Project IDs are local to a machine. Share in-flight reads across hover, drag and virtual list remounts.
type Entry = { until: number; value?: LinkMetadata; pending?: Promise<void> }
const icons = new WeakMap<KokoClient, Map<string, Entry>>()

async function load(owner: KokoClient, id: string, entry: Entry) {
  try {
    const response = await owner.fetch(`/projects/${encodeURIComponent(id)}/icon`)
    entry.value = response.ok ? await response.json() as LinkMetadata : undefined
  } catch {
    // Offline machines and older daemons keep the folder.
  } finally {
    entry.until = Date.now() + (entry.value ? 600_000 : 60_000)
    entry.pending = undefined
  }
}

export function ProjectMark({ project, open, sticky = false }: { project: Project; open: boolean; sticky?: boolean }) {
  const t = useTheme()
  const { id } = project
  const owner = useProjectLive(id) ? projectClientOrNull(id) : null
  const [, refresh] = useState(0)
  useEffect(() => {
    if (!owner) return
    let cache = icons.get(owner)
    if (!cache) icons.set(owner, cache = new Map())
    let entry = cache.get(id)
    if (!entry) {
      if (cache.size >= 256) cache.delete(cache.keys().next().value!)
      cache.set(id, entry = { until: 0 })
    }
    if (entry.until > Date.now()) return
    const previous = entry.value
    entry.pending ??= load(owner, id, entry)
    let mounted = true
    void entry.pending.then(() => { if (mounted && previous !== entry.value) refresh(n => n + 1) })
    return () => { mounted = false }
  }, [owner, id])
  const data = owner && icons.get(owner)?.get(id)?.value
  const icon = data && replyFavicon(data, t.surface, [opaqueColor(t.textSecondary, t.surface), t.text])
  if (!icon?.src.startsWith('data:image/png;base64,')) return <Icon source={isGroupProject(project) ? N.folders : open ? N.folderOpen : N.folder} size={16} color={ink(t, 0.95)} />
  const size = icon.plate ? 12 : 16
  return (
    <div testId={sticky ? undefined : `project-icon-${id}`} style={{ ...markSlot, backgroundColor: icon.plate, borderRadius: 4, pointerEvents: 'none' }}>
      <img src={icon.src} alt="" objectFit="contain" style={{ width: size, height: size }} />
    </div>
  )
}
