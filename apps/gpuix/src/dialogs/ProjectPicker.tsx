import { Working } from '../kit/Working.tsx'
import { useEffect, useRef, useState } from 'react'
import type { ProjectsBrowseResult } from '../../../../packages/koko-client/src/types.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { RADIUS } from '../kit/controls.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { getClient } from '../state.ts'
import { addProjectToCurrentSpace } from '../spaces/add.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { GROUP_COPY } from '../../../../packages/koko-client/src/groups.ts'
import { showDialog } from './store.ts'
import { PROJECT_PICKER_EMPTY, PROJECT_PICKER_TRUNCATED, projectPickerSpoken } from './projectPickerSpoken.ts'

/** `group`: "Choose the group folder" for a group project (L3 sheet 1): the chosen folder opens the group sheet instead of being added. */
export function ProjectPicker({ close, group = false }: { close: () => void; group?: boolean }) {
  const t = useTheme()
  const [client] = useState(() => getClient()!)
  const [path, setPath] = useState('')
  const [listing, setListing] = useState<ProjectsBrowseResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(true)
  const sequence = useRef(0)
  const failed = useRef<'browse' | 'add'>('browse')
  const browse = async (path?: string) => {
    const attempt = ++sequence.current
    failed.current = 'browse'
    setBusy(true); setError(null)
    try { const next = await client.call('projects.browse', path ? { path } : {}); if (attempt === sequence.current) { setPath(next.path); setListing(next) } }
    catch (e) { if (attempt === sequence.current) setError(asError(e)) }
    finally { if (attempt === sequence.current) setBusy(false) }
  }
  useEffect(() => { void browse(); return () => { sequence.current++ } }, [client])
  const add = async () => {
    if (group) return showDialog({ kind: 'group', path: path.trim() })
    failed.current = 'add'
    setBusy(true); setError(null)
    try {
      // Into the active space; a folder that is a project elsewhere stays there, with a toast that offers to move it.
      await addProjectToCurrentSpace(path.trim())
      if (getClient() !== client) return
      close()
    } catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  return <Dialog onClose={close} width={512} testId="project-picker"><DialogHeader title={group ? GROUP_COPY.chooseGroupFolder : 'Add project'} description={group ? GROUP_COPY.addMenuGroupDetail : `Choose a folder on ${activeEnvironment().name}.`} onClose={close} />
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 12, paddingLeft:16, paddingRight:16, paddingTop:0, paddingBottom:12 }}>
      <div testId="project-picker-announcer" role="status" aria-live="polite" aria-label={projectPickerSpoken({ busy, failed: !!error, listing: listing ? { path: listing.path, count: listing.directories.length, hasMore: listing.has_more } : null })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Label color={t.text} size={14}>Folder path</Label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><TextField testId="project-picker-path" autoFocus size="lg" label="Project folder path" value={path} onChange={setPath} onSubmit={() => void browse(path)} width="100%" /><Button size="lg" variant="secondary" testId="project-picker-open" disabled={busy || !path} onClick={() => void browse(path)}>Open folder</Button></div>
      <div style={{height:256,width:'100%',borderWidth:1,borderColor:t.border,borderRadius:RADIUS.field,padding:4}}><virtual-list testId="project-picker-folders" style={{height:246,width:'100%'}}>
        {listing?.parent && <div key="parent"><FolderRow testId="project-picker-parent" disabled={busy} onClick={() => void browse(listing.parent!)} name="Parent folder" /></div>}
        {listing?.directories.map((directory) => <div key={directory.path}><FolderRow disabled={busy} onClick={() => void browse(directory.path)} name={directory.name} /></div>)}
        {busy && <div key="loading" style={{ padding: 12 }}><Working size={12} label="Loading folders" /></div>}
        {!busy && listing?.directories.length === 0 && <div key="empty" style={{ padding: 12 }}><Label color={t.textSecondary} size={12}>{PROJECT_PICKER_EMPTY}</Label></div>}
        {listing?.has_more && <div key="more" style={{ padding: 12 }}><Label color={t.textSecondary} size={12}>{PROJECT_PICKER_TRUNCATED}</Label></div>}
      </virtual-list></div>
      <ProblemLine error={error} action={error && failed.current === 'browse' ? 'open that folder' : 'add that folder'} retry={() => void (failed.current === 'browse' ? browse(path) : add())} testId="project-picker-problem" />
      <div style={{ display: 'flex', justifyContent: 'flex-end',paddingTop:12 }}><Button size="lg" variant="primary" testId="project-picker-add" disabled={busy || !path.trim()} onClick={() => void add()}>{group ? 'Choose this folder' : 'Add this folder'}</Button></div>
    </div>
  </Dialog>
}

function FolderRow({name,onClick,disabled,testId}:{name:string;onClick:()=>void;disabled:boolean;testId?:string}) {
 const t=useTheme()
 return <div testId={testId} tabIndex={disabled?-1:0} aria-label={name} onClick={()=>{if(!disabled)onClick()}} onKeyDown={e=>{if(!disabled&&(e.key==='enter'||e.key==='space'))onClick()}} style={{display:'flex',alignItems:'center',gap:8,minHeight:34,paddingLeft:8,paddingRight:8,borderRadius:6,hover:{backgroundColor:t.hover}}}><Icon source={N.folder} size={14} color={t.text}/><Label color={t.text} size={14} lineHeight={22}>{name}</Label></div>
}
