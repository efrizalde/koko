// Reports (#1070): the Markdown and HTML reports this commit's checks published, under the description.
// No reports, no section. Markdown renders in place; HTML opens as source text only, never rendered.
// The list is read once per commit and a report is read only when opened. Nothing polls.
import { useEffect, useMemo, useState } from 'react'
import type { ReportArtifact, ReportFile } from '../../../../../packages/koko-client/src/types.ts'
import { errorMessage } from '../../../../../packages/koko-client/src/problem.ts'
import { Icon } from '../../icons.tsx'
import { N } from '../../nav/glyphs.ts'
import { Button } from '../../kit/Button.tsx'
import { highlightRing } from '../../kit/highlightRing.ts'
import { Spinner } from '../../kit/Spinner.tsx'
import { Tip } from '../../nav/overlay.tsx'
import { FONT_MONO } from '../../theme.ts'
import { cachedMarkdownTheme as markdownTheme } from '../../transcript/kit.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { prCall, usePullMachine } from '../client.ts'
import { openUrl } from '../PrStates.tsx'
import { GithubMarkdown } from '../markdown/GithubMarkdown.tsx'
import { reportArtifactLabel, reportFileLabel, reportKindWord, reportSize } from './reportsModel.ts'

export function Reports({ projectId, repo, headSha }: { projectId: string; repo?: string; headSha: string }) {
  const t = useTheme()
  const machine = usePullMachine(projectId)
  const [artifacts, setArtifacts] = useState<ReportArtifact[] | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)
  const [files, setFiles] = useState<Record<number, ReportFile[]>>({})
  const [openPath, setOpenPath] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState<{ id: number; text: string } | null>(null)
  // A report body sits under the Reports heading, so its own headings stay at or below that size.
  const theme = useMemo(() => { const base = markdownTheme(t); return { ...base, markdown: { ...base.markdown, codeWrap: true, headingSizes: [14, 13.5, 13, 13, 13, 13], headingLineHeights: [19, 18, 18, 18, 18, 18], headingWeights: [600, 600, 600, 600, 600, 600], headingMarginTop: 0.8, headingMarginBottom: 0.3 } } }, [t])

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

  const load = (artifact: ReportArtifact) => {
    if (busyId != null) return
    setError(null)
    setBusyId(artifact.id)
    prCall(projectId, 'github.actions.artifacts', { project_id: projectId, ...(repo ? { repo } : {}), head_sha: headSha, artifact_id: artifact.id }, machine)
      .then(result => setFiles(current => ({ ...current, [artifact.id]: result.files ?? [] })))
      .catch(cause => setError({ id: artifact.id, text: errorMessage(cause) }))
      .finally(() => setBusyId(null))
  }

  const toggle = (artifact: ReportArtifact) => {
    if (openId === artifact.id) { setOpenId(null); setOpenPath(null); return }
    if (artifact.expired || busyId != null) return
    setOpenId(artifact.id)
    setOpenPath(null)
    if (!files[artifact.id]) load(artifact)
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
        // While one artifact reads, other rows are marked disabled instead of taking a dead click.
        const blocked = busyId != null && busyId !== artifact.id
        const rowError = error?.id === artifact.id ? error.text : null
        return <div key={artifact.id} style={column}>
          <div testId={`pr-report-${artifact.id}`} aria-label={reportArtifactLabel(artifact.name, artifact.size_bytes, artifact.expired === true)} aria-busy={busyId === artifact.id}
            {...(artifact.expired ? {} : { role: 'button' as const, tabIndex: blocked ? -1 : 0, 'aria-expanded': open, 'aria-disabled': blocked, onKeyDown: press(() => toggle(artifact)) })}
            onClick={() => toggle(artifact)}
            style={{ ...row, gap: 8, minHeight: 36, paddingLeft: 6, paddingRight: 6, marginLeft: -6, marginRight: -6, borderRadius: 7, opacity: blocked ? 0.55 : 1, cursor: artifact.expired || blocked ? 'default' : 'pointer', ...(artifact.expired || blocked ? {} : { hover: { backgroundColor: t.hover }, focusVisible: { boxShadow: highlightRing(t) } }) }}>
            {/* An expired row keeps the chevron box, invisible, so every name shares one left edge. An empty spacer collapses. */}
            <div aria-hidden style={{ display: 'flex', flexShrink: 0, opacity: artifact.expired ? 0 : 1 }}>
              <Icon source={open ? N.chevronDown : N.chevronRight} size={12} color={t.textTertiary} />
            </div>
            <Tip label={artifact.name} rootStyle={{ flexGrow: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', flexGrow: 1, minWidth: 0 }}>
                <Label color={artifact.expired ? t.textTertiary : t.text} size={13.5} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{artifact.name}</Label>
              </div>
            </Tip>
            {busyId === artifact.id && <Spinner size={12} />}
            <Label color={t.textTertiary} size={12} lineHeight={16} style={{ flexShrink: 0 }}>{artifact.expired ? 'Expired' : reportSize(artifact.size_bytes)}</Label>
          </div>
          {open && <div style={{ ...column, paddingLeft: 20, paddingBottom: 10 }}>
            {rowError && <div style={{ ...row, gap: 8, alignItems: 'center' }}>
              <Label color={t.red} size={13} lineHeight={18} style={{ flexGrow: 1, minWidth: 0 }}>{rowError}</Label>
              <Button variant="ghost" size="sm" testId="pr-report-retry" busy={busyId === artifact.id} onClick={() => load(artifact)}>Retry</Button>
            </div>}
            {shown && shown.length === 0 && !rowError && <Label color={t.textSecondary} size={13} lineHeight={18}>No Markdown or HTML reports in this artifact.</Label>}
            {shown?.map(file => {
              const fileOpen = openPath === file.path
              return <div key={file.path} style={column}>
                <div testId="pr-report-file" role="button" tabIndex={0} aria-expanded={fileOpen} aria-label={reportFileLabel(file.path, file.kind, file.too_large === true)}
                  onClick={() => setOpenPath(fileOpen ? null : file.path)} onKeyDown={press(() => setOpenPath(fileOpen ? null : file.path))}
                  style={{ ...row, gap: 8, minHeight: 32, paddingLeft: 6, paddingRight: 6, marginLeft: -6, marginRight: -6, borderRadius: 7, cursor: 'pointer', hover: { backgroundColor: t.hover }, focusVisible: { boxShadow: highlightRing(t) } }}>
                  <Icon source={fileOpen ? N.chevronDown : N.chevronRight} size={12} color={t.textTertiary} />
                  <Tip label={file.path} rootStyle={{ flexGrow: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', flexGrow: 1, minWidth: 0 }}>
                      <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{file.path}</Label>
                    </div>
                  </Tip>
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
