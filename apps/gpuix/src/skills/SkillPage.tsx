// A skill's page: what it is, where it comes from and what it holds, without leaving Koko or allowing a file outside the
// workspace first. Every place that names a skill opens it: a sent message's chip, a skill tool row, a read of its
// SKILL.md (thread tabs, `tabs/Body.tsx`) and Settings › Skills (a sheet, `Skills.tsx`). It reads through `skills.read`,
// which opens only a skill the daemon lists and only files inside its folder.
//
// Layout: a header (glyph, name, source badges, description, quiet actions) over two panes. The rail holds the details
// (source, folder, the rest of the front matter) and the files; the content pane shows the chosen file, Markdown as a
// document and anything else as code. Narrow, the rail folds into one meta line and a row of file chips.
import { Working } from '../kit/Working.tsx'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { skillSourceLabel } from '../../../../packages/koko-client/src/skillSources.ts'
import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'
import type { SkillsReadParams, SkillsReadResult } from '../../../../packages/koko-client/src/types.ts'
import { G } from '../composer/glyphs.ts'
import { FileCode } from '../dock/Explorer.tsx'
import { LoadingLines } from '../dock/loading.tsx'
import { MarkdownPreview } from '../dock/MarkdownPreview.tsx'
import { Icon } from '../icons.tsx'
import { Badge } from '../kit/Badge.tsx'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../kit/Empty.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { menuFileIcons } from '../native/diff-file-icons.ts'
import { fileIconColors } from '../native/file-icon-colors.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { getFileIconName } from '../shared/lib/kit/fileIcons.ts'
import { FONT_MONO } from '../theme.ts'
import { copyText } from '../transcript/store.ts'
import { toast } from '../shell/toasts.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { fileRows, isMarkdownFile, skillDocument, skillPageProblem, skillSource, type SkillDetail, type SkillFileRow } from './skillPage.ts'
import { A } from '../motion/actionGlyphs.ts'

/** Below this width the rail folds into the header. */
const RAIL_MIN_PAGE = 680
const RAIL_WIDTH = 264

export interface SkillPageProps {
  /** The skill's `SKILL.md` (or folder) as `skills.list` gives it. */
  path: string
  /** Shown until the page has read the skill. */
  name: string
  /** The daemon on the skill's machine; null while it is not connected. */
  client: KokoClient | null
  /** The project and agent whose skills may be read; omitted, the user skill folders. */
  scope?: Pick<SkillsReadParams, 'project_id' | 'provider' | 'instance'>
  threadId?: string
  width: number
  /** Open a file of the skill in the editor (a thread tab); absent where there is no thread. */
  onOpenFile?: (path: string) => void
  /** In a sheet: the header's close button. */
  onClose?: () => void
  testId?: string
}

type Load = { key: string; page: SkillsReadResult } | { key: string; error: unknown }

export function SkillPage({ path, name, client, scope, threadId, width, onOpenFile, onClose, testId = 'skill-page' }: SkillPageProps) {
  const [file, setFile] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [load, setLoad] = useState<Load | null>(null)
  const scopeKey = scope ? `${scope.project_id ?? ''}|${scope.provider ?? ''}|${scope.instance ?? ''}` : ''
  const key = `${path}|${scopeKey}|${file ?? ''}|${retry}`
  useEffect(() => {
    if (!client) return
    let live = true
    client.call('skills.read', { path, ...(file ? { file } : {}), ...(scope ?? {}) }).then(
      (page) => { if (live) setLoad({ key, page }) },
      (error: unknown) => { if (live) setLoad({ key, error }) },
    )
    return () => { live = false }
    // `scope` is read through `scopeKey`, which `key` carries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key])
  // The page last read stays up while another file of it loads, so choosing a file never blanks the page.
  const [shown, setShown] = useState<SkillsReadResult | null>(null)
  const current = load?.key === key ? load : null
  if (current && 'page' in current && current.page !== shown) setShown(current.page)
  const failed = current && 'error' in current ? current.error : null
  const loading = !current

  if (!client) return <Centered testId={testId}><Unavailable title="This skill's machine isn't connected" description="Its page opens again once Koko reaches the machine." /></Centered>
  if (!shown) {
    if (failed) return <Centered testId={testId}><Failure error={failed} name={name} path={path} onOpenFile={onOpenFile} retry={() => setRetry((n) => n + 1)} /></Centered>
    return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}><LoadingLines testId="skill-page-loading" /></div>
  }

  const page = shown
  const wide = width >= RAIL_MIN_PAGE
  const absolute = joinPath(page.folder, page.file)
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
      <Header page={page} wide={wide} onOpenFile={onOpenFile ? () => onOpenFile(absolute) : undefined} onClose={onClose} onPick={setFile} />
      <div style={{ display: 'flex', flexDirection: 'row', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
        {wide && <Rail page={page} selected={page.file} onPick={setFile} />}
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
          <FileBar page={page} loading={loading && !!file && file !== page.file} />
          {failed
            ? <div style={{ padding: 16 }}><ProblemLine error={failed} action={`open ${file ?? 'the file'}`} retry={() => setRetry((n) => n + 1)} testId="skill-page-file-problem" /></div>
            : <FileBody key={`${page.folder}|${page.file}`} page={page} threadId={threadId} />}
        </div>
      </div>
    </div>
  )
}

/** Glyph, name and badges; the description below; quiet actions at the end. Narrow, the details' gist and the files join it. */
function Header({ page, wide, onOpenFile, onClose, onPick }: { page: SkillsReadResult; wide: boolean; onOpenFile?: () => void; onClose?: () => void; onPick: (file: string) => void }) {
  const t = useTheme()
  const skill = page.skill
  const title = skill.display_name || skill.name
  const accent = t.v('--color-accent-blue')
  return (
    <div testId="skill-page-header" style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 20, paddingRight: 12, paddingTop: 16, paddingBottom: 14, flexShrink: 0, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, minWidth: 0 }}>
        <div style={{ display: 'flex', width: 36, height: 36, borderRadius: 9, alignItems: 'center', justifyContent: 'center', flexShrink: 0, backgroundColor: ink(t, 0.06) }}>
          <Icon source={G.skill} size={18} color={accent} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, flexShrink: 1, minWidth: 0, paddingTop: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Label color={t.text} size={16} lineHeight={22} weight={600} truncate>{title}</Label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
              <Badge variant="secondary" testId="skill-page-source">{skillSourceLabel(skill)}</Badge>
              {!skill.enabled && <Badge variant="outline" testId="skill-page-off">Off</Badge>}
            </div>
          </div>
          {skill.description
            ? <Label color={t.textSecondary} size={13} lineHeight={19} style={{ userSelect: 'text' }}>{skill.description}</Label>
            : <Label color={t.textTertiary} size={13} lineHeight={19}>No description</Label>}
          {!wide && <Label color={t.textTertiary} size={12} lineHeight={17} truncate>{`${skillSource(skill)} · ${filesWord(page.files.length, page.files_truncated)}`}</Label>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <IconButton size="sm" icon={A.copyFolderPath} label="Copy folder path" testId="skill-page-copy-path" onClick={() => { void copyText(page.folder).then((ok) => { if (ok) toast('Copied the folder path') }) }} />
          {onOpenFile && <Button size="sm" variant="ghost" testId="skill-page-open-file" onClick={onOpenFile}>Open in editor</Button>}
          {onClose && <IconButton size="sm" icon={A.closeDialog} label="Close" testId="skill-page-close" onClick={onClose} />}
        </div>
      </div>
      {!wide && page.files.length > 1 && <FileChips page={page} onPick={onPick} />}
    </div>
  )
}

/** The rail: About (source, folder, the rest of the front matter) and the files. */
function Rail({ page, selected, onPick }: { page: SkillsReadResult; selected: string; onPick: (file: string) => void }) {
  const t = useTheme()
  const skill = page.skill
  const about: SkillDetail[] = [
    { label: 'Source', value: skillSource(skill) },
    ...(skill.plugin ? [{ label: 'Plugin', value: skill.plugin }] : []),
    ...(!skill.enabled ? [{ label: 'Status', value: 'Turned off for this agent' }] : []),
  ]
  const details = useMemo(() => page.file === page.files[0]?.path ? skillDocument(page.read.content).details : [], [page])
  // Details belong to the SKILL.md: kept while another file of the skill is shown.
  const [kept, setKept] = useState<SkillDetail[]>(details)
  if (details.length && details !== kept) setKept(details)
  const rows = useMemo(() => fileRows(page.files), [page.files])
  return (
    <div testId="skill-page-rail" style={{ display: 'flex', flexDirection: 'column', width: RAIL_WIDTH, flexShrink: 0, minHeight: 0, overflow: 'scroll', borderRightWidth: 1, borderColor: t.surfaceDivider, paddingTop: 12, paddingBottom: 16 }}>
      <RailHeading>About</RailHeading>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
        {about.map((detail) => <DetailRow key={detail.label} detail={detail} />)}
        <FolderRow folder={page.folder} />
        {kept.map((detail) => <DetailRow key={`fm-${detail.label}`} detail={detail} />)}
      </div>
      <RailHeading count={rows.length}>Files</RailHeading>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, paddingLeft: 8, paddingRight: 8 }}>
        {rows.map((row) => <FileRow key={row.path} row={row} selected={row.path === selected} onPick={() => onPick(row.path)} />)}
      </div>
      {page.files_truncated && <Label color={t.textTertiary} size={12} lineHeight={17} style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>More files are in the folder than are listed here.</Label>}
    </div>
  )
}

function RailHeading({ children, count }: { children: string; count?: number }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 16, paddingRight: 16 }}>
      <Label color={t.textTertiary} size={11} lineHeight={14} weight={600}>{children}</Label>
      {count !== undefined && <Label color={t.textTertiary} size={11} lineHeight={14}>{String(count)}</Label>}
    </div>
  )
}

function DetailRow({ detail }: { detail: SkillDetail }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <Label color={t.textTertiary} size={12} lineHeight={16}>{detail.label}</Label>
      <Label color={t.text} size={13} lineHeight={18} style={{ userSelect: 'text' }}>{detail.value}</Label>
    </div>
  )
}

/** The folder, in mono; the tooltip holds it whole and a click copies it. */
function FolderRow({ folder }: { folder: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <Label color={t.textTertiary} size={12} lineHeight={16}>Folder</Label>
      <Tip label={`${folder} · click to copy`}>
        <div role="button" tabIndex={0} aria-label={`Copy ${folder}`} testId="skill-page-folder"
          onClick={() => { void copyText(folder).then((ok) => { if (ok) toast('Copied the folder path') }) }}
          onKeyDown={(e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space' || e.key === ' ') { void copyText(folder).then((ok) => { if (ok) toast('Copied the folder path') }) } }}
          style={{ display: 'flex', minWidth: 0, cursor: 'pointer', borderRadius: 4, hover: { backgroundColor: t.hover } }}>
          <Label color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} truncate>{folder}</Label>
        </div>
      </Tip>
    </div>
  )
}

function FileIcon({ path, size = 14 }: { path: string; size?: number }) {
  const t = useTheme()
  const kind = getFileIconName(path)
  return <Icon source={menuFileIcons[kind] ?? menuFileIcons['code-brackets']!} size={size} color={fileIconColors[kind] ?? t.text} />
}

function FileRow({ row, selected, onPick }: { row: SkillFileRow; selected: boolean; onPick: () => void }) {
  const t = useTheme()
  return (
    <div role="button" tabIndex={0} aria-pressed={selected} aria-label={`Show ${row.path}`} testId={`skill-page-file-${row.path}`}
      onClick={onPick}
      onKeyDown={(e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space' || e.key === ' ') onPick() }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, height: 28, paddingLeft: 8, paddingRight: 8, borderRadius: 6, cursor: 'pointer', minWidth: 0,
        backgroundColor: selected ? t.selected : 'rgba(0, 0, 0, 0)', hover: { backgroundColor: selected ? t.selected : t.hover } }}>
      <FileIcon path={row.path} />
      <div style={{ display: 'flex', alignItems: 'center', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {row.folder && <Label color={t.textTertiary} size={13} lineHeight={18} truncate style={{ flexShrink: 1 }}>{row.folder}</Label>}
        <Label color={selected ? t.text : t.textSecondary} size={13} lineHeight={18} weight={selected ? 500 : undefined} truncate style={{ flexShrink: 0, maxWidth: '100%' }}>{row.name}</Label>
      </div>
      <Label color={t.textTertiary} size={11} lineHeight={14} style={{ flexShrink: 0 }}>{row.size}</Label>
    </div>
  )
}

/** Narrow pages: the files as a wrapping row of chips under the header. */
function FileChips({ page, onPick }: { page: SkillsReadResult; onPick: (file: string) => void }) {
  const t = useTheme()
  return (
    <div testId="skill-page-file-chips" style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 4, paddingLeft: 48 }}>
      {page.files.slice(0, 12).map((file) => {
        const selected = file.path === page.file
        return (
          <div key={file.path} role="button" tabIndex={0} aria-pressed={selected} aria-label={`Show ${file.path}`} onClick={() => onPick(file.path)}
            onKeyDown={(e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space' || e.key === ' ') onPick(file.path) }}
            style={{ display: 'flex', alignItems: 'center', gap: 5, height: 22, paddingLeft: 5, paddingRight: 7, borderRadius: 5, cursor: 'pointer', maxWidth: 220,
              backgroundColor: selected ? t.selected : ink(t, 0.06), hover: { backgroundColor: selected ? t.selected : ink(t, 0.1) } }}>
            <FileIcon path={file.path} size={12} />
            <Label color={selected ? t.text : t.textSecondary} size={12} lineHeight={16} truncate>{file.path}</Label>
          </div>
        )
      })}
      {page.files.length > 12 && <Label color={t.textTertiary} size={12} lineHeight={22}>{`+${page.files.length - 12}`}</Label>}
    </div>
  )
}

/** Which file the content pane shows, its size, and when it was cut. */
function FileBar({ page, loading }: { page: SkillsReadResult; loading: boolean }) {
  const t = useTheme()
  return (
    <div testId="skill-page-file-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 34, paddingLeft: 16, paddingRight: 12, flexShrink: 0, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>
      <FileIcon path={page.file} />
      <Label color={t.textSecondary} size={12} lineHeight={16} font={FONT_MONO} truncate style={{ flexShrink: 1 }}>{page.file}</Label>
      <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{formatBytes(page.read.size)}</Label>
      {page.read.truncated && <Badge variant="warning" testId="skill-page-truncated">{`First ${formatBytes(page.read.content.length)} shown`}</Badge>}
      <div style={{ flexGrow: 1 }} />
      {loading && <Working size={12} lineHeight={16} label="Opening" />}
    </div>
  )
}

/** The chosen file: a SKILL.md without the front matter the page already shows, other Markdown as a document, the rest as code. */
function FileBody({ page, threadId }: { page: SkillsReadResult; threadId?: string }) {
  const absolute = joinPath(page.folder, page.file)
  const isSkill = page.file === page.files[0]?.path && /^skill\.md$/i.test(page.file)
  const source = useMemo(() => isSkill ? skillDocument(page.read.content).body : page.read.content, [isSkill, page.read.content])
  if (page.read.binary) return <Centered><Unavailable title="This file isn't text" description={`${page.file} · ${formatBytes(page.read.size)}. Open the folder to use it.`} /></Centered>
  if (!source.trim()) return <Centered><Unavailable title={isSkill ? 'This skill has no instructions yet' : 'This file is empty'} description={isSkill ? 'Its SKILL.md holds only its name and description.' : page.file} /></Centered>
  if (isMarkdownFile(page.file)) return <MarkdownPreview source={source} threadId={threadId} file={absolute} outline={false} />
  return <FileCode content={source} path={page.file} />
}

function Failure({ error, name, path, onOpenFile, retry }: { error: unknown; name: string; path: string; onOpenFile?: (path: string) => void; retry: () => void }) {
  const kind = skillPageProblem(error)
  const open = onOpenFile && <Button size="sm" variant="secondary" testId="skill-page-fallback-open" onClick={() => onOpenFile(path)}>Open SKILL.md</Button>
  if (kind === 'update') return <Unavailable title="Update Koko on this skill's machine" description="Its Koko is older than this one and can't show skill pages yet." action={open} />
  if (kind === 'missing') return <Unavailable title={`${name} isn't a skill here`} description="It was moved or deleted, or this thread's agent doesn't read the folder it's in." action={open} />
  return <div style={{ display: 'flex', width: '100%', maxWidth: 520, padding: 16 }}><ProblemLine error={error} action={`open the ${name} skill`} retry={retry} testId="skill-page-problem" /></div>
}

function Unavailable({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <Empty testId="skill-page-empty">
      <EmptyHeader play={false}>
        <EmptyMedia variant="icon" icon={G.skill} />
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  )
}

function Centered({ children, testId }: { children: ReactNode; testId?: string }) {
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center' }}>{children}</div>
}

const filesWord = (count: number, more?: boolean) => `${count}${more ? '+' : ''} ${count === 1 && !more ? 'file' : 'files'}`

/** `folder` and a `/`-separated path inside it, in the folder's own separator. */
function joinPath(folder: string, file: string): string {
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/'
  return `${folder.replace(/[\\/]+$/, '')}${separator}${file.split('/').join(separator)}`
}
