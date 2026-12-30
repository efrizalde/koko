// Reports (#1070): the Markdown and HTML reports this commit's checks published, under the description.
// No reports, no section. Markdown renders in place; HTML opens as source text only, never rendered.
// The list is read once per commit and a report is read only when opened. Nothing polls.
import { useEffect, useMemo, useState } from 'react'
import type { ReportArtifact, ReportFile } from '../../../../../packages/koko-client/src/types.ts'
import { errorMessage } from '../../../../../packages/koko-client/src/problem.ts'
import { Icon } from '../../icons.tsx'
import { N } from '../../nav/glyphs.ts'
import { Spinner } from '../../kit/Spinner.tsx'
import { FONT_MONO } from '../../theme.ts'
import { cachedMarkdownTheme as markdownTheme } from '../../transcript/kit.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { prCall, usePullMachine } from '../client.ts'
import { openUrl } from '../PrStates.tsx'
import { GithubMarkdown } from '../markdown/GithubMarkdown.tsx'
import { reportKindWord, reportSize } from './reportsModel.ts'

export function Reports({ projectId, repo, headSha }: { projectId: string; repo?: string; headSha: string }) {
  const t = useTheme()
  const machine = usePullMachine(projectId)
  const [artifacts, setArtifacts] = useState<ReportArtifact[] | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)
  const [files, setFiles] = useState<Record<number, ReportFile[]>>({})
  const [openPath, setOpenPath] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const theme = useMemo(() => { const base = markdownTheme(t); return { ...base, markdown: { ...base.markdown, codeWrap: true } } }, [t])

  useEffect(() => {
    let live = true
    setArtifacts(null)
    setOpenId(null)
    setOpenPath(null)
    setError(null)
    prCall(projectId, 'github.actions.artifacts', { project_id: projectId, ...(repo ? { repo } : {}), head_sha: headSha }, machine)
      .then(result => { if (live) setArtifacts(result.artifacts) })
      // Reports are optional beside the checks: a failed list shows no section, not an error card.
      .catch(() => { if (live) setArtifacts([]) })
    return () => { live = false }
  }, [projectId, repo, headSha, machine])

  if (!artifacts?.length) return null

  const toggle = (artifact: ReportArtifact) => {
    if (openId === artifact.id) { setOpenId(null); setOpenPath(null); return }
    if (artifact.expired || busyId != null) return
    setOpenId(artifact.id)
    setOpenPath(null)
    setError(null)
    if (files[artifact.id]) return
    setBusyId(artifact.id)
    prCall(projectId, 'github.actions.artifacts', { project_id: projectId, ...(repo ? { repo } : {}), head_sha: headSha, artifact_id: artifact.id }, machine)
      .then(result => setFiles(current => ({ ...current, [artifact.id]: result.files ?? [] })))
      .catch(cause => setError(errorMessage(cause)))
      .finally(() => setBusyId(null))
  }

  const press = (act: () => void) => (e: { key?: string; preventDefault?: () => void }) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault?.(); act() }
  }

  return <div testId="pr-reports" style={{ ...column, marginTop: 28, paddingTop: 22, borderTopWidth: 1, borderColor: t.surfaceDivider }}>
    <Label color={t.text} size={14} lineHeight={20} weight={600}>Reports</Label>
    <div style={{ ...column, marginTop: 6 }}>
      {artifacts.map(artifact => {
        const open = openId === artifact.id
        const shown = files[artifact.id]
        return <div key={artifact.id} style={column}>
          <div testId={`pr-report-${artifact.id}`} {...(artifact.expired ? {} : { role: 'button' as const, tabIndex: 0, 'aria-expanded': open, 'aria-label': `${artifact.name} report`, onKeyDown: press(() => toggle(artifact)) })}
            onClick={() => toggle(artifact)}
            style={{ ...row, gap: 8, minHeight: 36, paddingLeft: 6, paddingRight: 6, marginLeft: -6, marginRight: -6, borderRadius: 7, cursor: artifact.expired ? 'default' : 'pointer', hover: artifact.expired ? undefined : { backgroundColor: t.hover } }}>
            <Icon source={open ? N.chevronDown : N.chevronRight} size={12} color={t.textTertiary} />
            <Label color={artifact.expired ? t.textTertiary : t.text} size={13.5} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{artifact.name}</Label>
            {busyId === artifact.id && <Spinner size={12} />}
            <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{artifact.expired ? 'Expired' : reportSize(artifact.size_bytes)}</Label>
          </div>
          {open && <div style={{ ...column, paddingLeft: 20, paddingBottom: 10 }}>
            {error && <Label color={t.red} size={13} lineHeight={18}>{error}</Label>}
            {shown && shown.length === 0 && !error && <Label color={t.textSecondary} size={13} lineHeight={18}>No Markdown or HTML reports in this artifact.</Label>}
            {shown?.map(file => {
              const fileOpen = openPath === file.path
              return <div key={file.path} style={column}>
                <div testId="pr-report-file" role="button" tabIndex={0} aria-expanded={fileOpen} aria-label={`${file.path}, ${reportKindWord(file.kind)}`}
                  onClick={() => setOpenPath(fileOpen ? null : file.path)} onKeyDown={press(() => setOpenPath(fileOpen ? null : file.path))}
                  style={{ ...row, gap: 8, minHeight: 32, paddingLeft: 6, paddingRight: 6, marginLeft: -6, marginRight: -6, borderRadius: 7, cursor: 'pointer', hover: { backgroundColor: t.hover } }}>
                  <Icon source={fileOpen ? N.chevronDown : N.chevronRight} size={12} color={t.textTertiary} />
                  <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{file.path}</Label>
                  <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{file.too_large ? 'Too large' : reportKindWord(file.kind)}</Label>
                </div>
                {fileOpen && (file.too_large
                  ? <Label color={t.textSecondary} size={13} lineHeight={18} style={{ paddingLeft: 20, paddingBottom: 8 }}>{`This report is ${reportSize(file.size_bytes)}, too large to open here.`}</Label>
                  : file.kind === 'html'
                    ? <div testId="pr-report-html-source" style={{ ...column, marginLeft: 20, marginBottom: 10, padding: 12, borderRadius: 8, backgroundColor: t.surface, borderWidth: 1, borderColor: t.surfaceDivider }}>
                        {(file.content ?? '').split('\n').map((line, index) => <Label key={index} color={t.textSecondary} size={12} lineHeight={17} font={FONT_MONO} style={{ userSelect: 'text', minWidth: 0, overflowWrap: 'anywhere' } as never}>{line || ' '}</Label>)}
                      </div>
                    : <div testId="pr-report-markdown" style={{ paddingLeft: 20, paddingBottom: 10 }}>
                        {/* Report Markdown is untrusted CI output: links open only as https, like the description, never app or file links. */}
                        <GithubMarkdown source={file.content ?? ''} theme={theme} style={{ color: t.text, fontSize: 14, userSelect: 'text' }} onLinkClick={e => e.value && openUrl(e.value)} />
                      </div>)}
              </div>
            })}
          </div>}
        </div>
      })}
    </div>
  </div>
}
