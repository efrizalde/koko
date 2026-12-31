import { createContext, useContext, type ReactNode } from 'react'
import { commandOutputWindow, failureParts, fileTree, type FileNode } from '../../../../packages/koko-client/src/toolPreviewDisplay.ts'
import type { ToolPreview } from '../../../../packages/koko-client/src/toolPreviewTypes.ts'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { muted } from './kit.tsx'
import { threadClient, usePaneAccess } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { resolveWorkspaceFile } from './fileLinks.ts'
import { reportError, useRowState } from './store.ts'
import { openNote } from '../notes/store.ts'
import { goPage, openThread } from '../nav/history.ts'
import { openTask } from '../tasks/store.ts'

const limit = (s: string, n = 500) => (s.length > n ? `${s.slice(0, n)}…` : s)
const linkStyle = { alignSelf: 'flex-start', justifyContent: 'flex-start', maxWidth: '100%', paddingLeft: 0 } as const
const column = { display: 'flex', flexDirection: 'column', minWidth: 0, gap: 2 } as const

function Text({ children, color, mono = false }: { children: string; color?: string; mono?: boolean }) {
  const t = useTheme()
  return (
    <Label size={13} lineHeight={20} color={color ?? (mono ? t.text : t.textSecondary)} font={mono ? FONT_MONO : undefined} style={{ userSelect: 'text', whiteSpace: 'normal', minWidth: 0 }}>
      {children}
    </Label>
  )
}

/** The folds above this one. Their ids key the saved open state, which outlives a page scrolled out of the transcript. */
const FoldPath = createContext('')

function Fold({ id, title, children, defaultOpen = false }: { id: string | number; title: string; children: ReactNode; defaultOpen?: boolean }) {
  const t = useTheme()
  const path = `${useContext(FoldPath)}/${id}`
  const [open, setOpen] = useRowState(`fold:${path}`, defaultOpen)
  return (
    <div aria-expanded={open} style={{ ...column, alignItems: 'flex-start', width: '100%' }}>
      <Button
        style={{ paddingLeft: 0, maxWidth: '100%' }}
        variant="ghost"
        size="sm"
        label={`${open ? 'Collapse' : 'Expand'} ${title}`}
        onClick={() => setOpen(!open)}
      >{`${open ? '▾' : '▸'} ${limit(title, 180)}`}</Button>
      {open && <div style={{ ...column, paddingLeft: 12, marginLeft: 3, borderLeftWidth: 1, borderColor: t.borderLight }}><FoldPath.Provider value={path}>{children}</FoldPath.Provider></div>}
    </div>
  )
}

function FileLink({ path, line, threadId, label }: { path: string; line?: number; threadId: ThreadId; label?: string }) {
  const pane = usePaneAccess()
  const open = async () => {
    try {
      const relative = await resolveWorkspaceFile(threadClient(threadId), threadId, path)
      if (!relative) throw new Error('File could not be resolved in this workspace.')
      openTabFromPane(pane.id, { kind: 'file', path: relative, root: 'thread', ...(line && line > 0 ? { line } : {}) })
    } catch (e) {
      reportError('Unable to open the file', e)
    }
  }
  return (
    <Button variant="ghost" size="sm" style={linkStyle} accent label={`Open ${path}${line ? ` line ${line}` : ''}`} onClick={() => void open()}>
      {limit(label ?? `${path}${line ? `:${line}` : ''}`, 180)}
    </Button>
  )
}

function TreeNodes({ nodes, threadId }: { nodes: FileNode[]; threadId: ThreadId }) {
  return (
    <>
      {nodes.map((node) =>
        node.directory ? (
          node.children.size ? (
            <Fold key={node.name} id={node.name} defaultOpen={nodes.length === 1} title={`${node.name}/`}>
              <TreeNodes nodes={[...node.children.values()]} threadId={threadId} />
            </Fold>
          ) : (
            <Text key={node.name}>{`${node.name}/`}</Text>
          )
        ) : (
          <FileLink key={node.name} path={node.path} label={node.name} threadId={threadId} />
        ),
      )}
    </>
  )
}

function JsonNode({ name, value, depth = 0 }: { name: string; value: unknown; depth?: number }) {
  const t = useTheme()
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).slice(0, 50)
    const title = `${name}: ${Array.isArray(value) ? `[${Object.keys(value).length}]` : `{${Object.keys(value).length}}`}`
    if (depth >= 6) return <Text mono>{`${title} …`}</Text>
    return (
      <Fold id={name} title={title} defaultOpen={depth === 0}>
        {entries.map(([key, child]) => (
          <JsonNode key={key} name={key} value={child} depth={depth + 1} />
        ))}
        {Object.keys(value).length > entries.length && <Text>More entries omitted</Text>}
      </Fold>
    )
  }
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      <Text mono>{limit(name) + ':'}</Text>
      <Text mono color={t.text}>{limit(JSON.stringify(value) ?? String(value))}</Text>
    </div>
  )
}

type PreviewProps = { preview: ToolPreview; threadId: ThreadId; commandShown?: boolean }

export function ToolPreviewBody({ stateKey, ...props }: PreviewProps & { stateKey: string }) {
  return <FoldPath.Provider value={stateKey}><Preview {...props} /></FoldPath.Provider>
}

function Preview({ preview, threadId, commandShown }: PreviewProps) {
  const t = useTheme()
  switch (preview.kind) {
    case 'records': {
      const open = (id: string) => {
        if (preview.target === 'thread') openThread(id)
        if (preview.target === 'note') openNote(id)
        if (preview.target === 'task') { goPage('tasks'); openTask(id) }
      }
      return (
        <div style={{ ...column, gap: 8 }}>
          {!preview.rows.length && <Text>No results</Text>}
          {preview.rows.slice(0, 12).map(({ id, label, detail }, i) => (
            <div key={i} style={{ ...column, borderTopWidth: i ? 1 : 0, borderColor: t.borderLight, paddingTop: i ? 8 : 0 }}>
              {id ? <Button variant="ghost" size="sm" style={linkStyle} accent onClick={() => open(id)}>{limit(label, 150)}</Button>
                : <Text color={t.text}>{limit(label)}</Text>}
              {!!detail && <Text>{limit(detail)}</Text>}
            </div>
          ))}
          {preview.rows.length > 12 && <Text>{`${preview.rows.length - 12} more in full output`}</Text>}
        </div>
      )
    }
    case 'command': {
      const { text: output, truncated } = commandOutputWindow(preview.text, 8192, 32)
      return (
        <div style={{ ...column, gap: 8 }}>
          {(preview.exitCode !== undefined || preview.durationMs !== undefined) && (
            <Text color={preview.exitCode ? t.red : undefined}>
              {[
                preview.exitCode !== undefined ? `Exit ${preview.exitCode}` : '',
                preview.durationMs !== undefined ? `${preview.durationMs} ms` : '',
              ].filter(Boolean).join(' · ')}
            </Text>
          )}
          {(!output || !commandShown) && <Text mono color={t.text}>{limit(`$ ${preview.command}`, 1000)}</Text>}
          {truncated && <Label size={12} lineHeight={18} color={muted(t)}>Earlier output omitted</Label>}
          {!!output && <Text mono color={preview.exitCode ? t.red : undefined}>{output}</Text>}
        </div>
      )
    }
    case 'agent':
      return (
        <div style={{ ...column, gap: 4 }}>
          <Text color={t.text}>{limit(preview.status)}</Text>
          <Text>{limit(preview.task, 1000)}</Text>
          {preview.progress && <Text>{limit(preview.progress, 1000)}</Text>}
          {preview.usage && <Text>{limit(preview.usage)}</Text>}
          {preview.result && <Text color={t.text}>{limit(preview.result, 4000)}</Text>}
        </div>
      )
    case 'gitLog':
      return (
        <div style={column}>
          {preview.commits.slice(0, 30).map((commit, i) => (
            <div key={`${commit.hash}-${i}`} style={{ ...column, gap: 2, marginTop: i ? 6 : 0, paddingTop: i ? 8 : 0, borderTopWidth: i ? 1 : 0, borderColor: t.borderLight }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
                <div style={{ flexShrink: 0 }}>
                  <Label size={12} lineHeight={20} color={t.textSecondary} font={FONT_MONO} style={{ userSelect: 'text' }}>
                    {commit.hash.length > 12 ? commit.hash.slice(0, 7) : commit.hash}
                  </Label>
                </div>
                <Label size={13} lineHeight={20} color={t.text} style={{ userSelect: 'text', whiteSpace: 'normal', minWidth: 0, flexGrow: 1, flexShrink: 1 }}>
                  {limit(commit.message, 1000)}
                </Label>
              </div>
              {(commit.author || commit.date) && (
                <Label size={12} lineHeight={18} color={muted(t)} style={{ userSelect: 'text', whiteSpace: 'normal', minWidth: 0 }}>
                  {limit([commit.author, commit.date].filter(Boolean).join(' · '))}
                </Label>
              )}
            </div>
          ))}
        </div>
      )
    case 'gitStatus':
      return (
        <div style={column}>
          {preview.branch && <Text mono>{limit(preview.branch)}</Text>}
          {!preview.files.length && <Text>No changes reported</Text>}
          {preview.files.slice(0, 32).map((file, i) => (
            <div key={`${file.path}-${i}`} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, minWidth: 0 }}>
              <div style={{ minWidth: 24 }}>
                <Text mono color={/D|deleted/.test(file.status) ? t.red : /A|new file|\?/.test(file.status) ? t.green : t.textSecondary}>
                  {limit(file.status, 20)}
                </Text>
              </div>
              {file.oldPath && <Text mono>{limit(`${file.oldPath} →`, 180)}</Text>}
              <FileLink path={file.path} threadId={threadId} />
            </div>
          ))}
        </div>
      )
    case 'search': {
      let remaining = 30
      const groups = preview.groups
        .slice(0, remaining)
        .map((group) => {
          const matches = group.matches.slice(0, remaining)
          remaining -= matches.length
          return { ...group, matches }
        })
        .filter((group) => group.matches.length > 0)
      return (
        <div style={column}>
          {groups.map((group, i) => (
            <div key={`${group.path}-${i}`} style={{ ...column, gap: 2, marginTop: i ? 6 : 0, paddingTop: i ? 8 : 0, borderTopWidth: i ? 1 : 0, borderColor: t.borderLight }}>
              <FileLink path={group.path} threadId={threadId} />
              {group.matches.map((match, j) => (
                <div key={j} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, minWidth: 0 }}>
                  <div style={{ minWidth: 36 }}>
                    <FileLink path={group.path} line={match.line} label={match.line ? String(match.line) : 'Open'} threadId={threadId} />
                  </div>
                  <Text mono>{limit(match.text)}</Text>
                </div>
              ))}
            </div>
          ))}
        </div>
      )
    }
    case 'list':
      return <div style={column}><TreeNodes nodes={fileTree(preview.entries)} threadId={threadId} /></div>
    case 'json':
      return <JsonNode name="value" value={preview.value} />
    case 'web':
      return (
        <div style={column}>
          {preview.results.slice(0, 30).map((result, i) => {
            let domain = ''
            let safe = false
            try {
              const url = new URL(result.url)
              domain = url.hostname
              safe = !!domain && (url.protocol === 'https:' || url.protocol === 'http:')
            } catch {
              /* invalid URL */
            }
            return (
              <div key={i} style={{ ...column, gap: 2, marginTop: i ? 6 : 0, paddingTop: i ? 8 : 0, borderTopWidth: i ? 1 : 0, borderColor: t.borderLight }}>
                {safe ? (
                  <Button variant="ghost" size="sm" style={linkStyle} accent label={`Open ${result.title}`} onClick={() => openUrl(result.url)}>
                    {limit(result.title || result.url, 180)}
                  </Button>
                ) : (
                  <Text>{limit(result.title || result.url, 180)}</Text>
                )}
                <Text>{limit(domain, 180)}</Text>
                {result.snippet && <Text>{limit(result.snippet)}</Text>}
              </div>
            )
          })}
        </div>
      )
    case 'tests':
      return (
        <div style={{ ...column, gap: 6 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
            {preview.passed !== undefined && <Text color={t.green}>{`${preview.passed} passed`}</Text>}
            {preview.failed !== undefined && <Text color={preview.failed ? t.red : undefined}>{`${preview.failed} failed`}</Text>}
            {preview.skipped !== undefined && <Text>{`${preview.skipped} skipped`}</Text>}
          </div>
          {preview.failures.slice(0, 30).map((failure, i) => {
            const { title, detail } = failureParts(failure, i)
            return detail ? (
              <Fold key={i} id={i} title={title} defaultOpen={i === 0}>
                <Text mono>{limit(detail, 4000)}</Text>
              </Fold>
            ) : <Text key={i} color={t.red}>{limit(title)}</Text>
          })}
        </div>
      )
    case 'error':
      return (
        <div style={column}>
          <Text color={t.red}>{limit(preview.message, 1000)}</Text>
          {preview.location && <Text mono>{limit(preview.location)}</Text>}
          {preview.detail && (
            <Fold id="details" title="Details">
              <Text mono>{limit(preview.detail, 4000)}</Text>
            </Fold>
          )}
        </div>
      )
    default:
      return null
  }
}
