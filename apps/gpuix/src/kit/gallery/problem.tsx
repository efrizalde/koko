// The three forms of a failure (`kit/Problem.tsx`): `ProblemState` in three panes, `ProblemRow` in three sections, and one `toast.problem`.
// `KIT_SECTION=problem`; `scripts/kit-problem-check.ts` drives it and captures it in light, dark, glass and increased contrast.
// The buttons record what was pressed instead of running a fix, so a check can press them without installing or signing in to anything.
import { useEffect, useState, type ComponentType } from 'react'
import { Label, useTheme } from '../../ui.tsx'
import { toast, Toaster } from '../../shell/toasts.tsx'
import { Icon } from '../../icons.tsx'
import { N } from '../../nav/glyphs.ts'
import { ProblemRow, ProblemState, type ProblemProps } from '../Problem.tsx'

type Spec = Omit<ProblemProps, 'primary' | 'secondary' | 'testId'> & { primary?: string; secondary?: string }

const SPECS: Spec[] = [
  { tone: 'info', icon: 'console', title: 'Install GitHub CLI to see pull requests', body: 'Koko reads pull requests and Actions runs through the GitHub CLI.', primary: 'Install GitHub CLI', secondary: 'Check again', detail: 'exec: "gh": executable file not found in %PATH%\nrun gh pr list --json number,title,state: exit status 127' },
  { tone: 'warning', icon: 'lock', title: 'Claude Code is signed out', body: 'Sign in again to keep working with this account. Your threads are kept.', primary: 'Sign in', secondary: 'Use another account', detail: 'claude: OAuth token expired (401 authentication_error)' },
  { tone: 'neutral', icon: 'offline', title: 'SatyaMas is offline', body: 'Your work there is safe. This thread opens again when SatyaMas reconnects.', primary: 'Try again', detail: 'ws://100.84.12.7:4199/ws: connection refused (os error 10061)' },
]

const ROWS: Spec[] = [
  { tone: 'warning', icon: 'lock', title: 'Claude Code is signed out', body: 'Sign in again to keep using this account.', primary: 'Sign in', secondary: 'Use another account', detail: 'claude: OAuth token expired (401 authentication_error)' },
  { tone: 'neutral', icon: 'offline', title: 'SatyaMas is offline', body: 'Threads on SatyaMas are safe and open again when it reconnects.', primary: 'Try again' },
  { tone: 'danger', icon: 'failed', title: 'Windows build failed', body: 'The NSIS step couldn’t find the signed daemon. Fix it or rerun the job.', primary: 'Rerun job', detail: 'makensis: File: "kokod.exe" -> no files found.' },
]

function Problems() {
  const t = useTheme()
  const [pressed, setPressed] = useState('none')
  useEffect(() => {
    toast.problem('Couldn’t start the thread on SatyaMas', {
      id: 'problem-gallery', tone: 'neutral', icon: 'offline', description: 'SatyaMas is offline. Your draft is kept.', duration: Infinity,
      action: { label: 'Try again', onClick: () => setPressed('toast-action') },
      secondary: { label: 'Copy', onClick: () => setPressed('toast-secondary') },
    })
    return () => toast.dismiss('problem-gallery')
  }, [])
  const press = (id: string) => () => setPressed(id)
  const buttons = (spec: Spec, id: string) => ({
    primary: spec.primary ? { label: spec.primary, onClick: press(`${id}-primary`) } : undefined,
    secondary: spec.secondary ? { label: spec.secondary, onClick: press(`${id}-secondary`) } : undefined,
  })
  return (
    <div style={{ position: 'relative', width: 1280, height: 820 }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: 1280, height: 440, display: 'flex' }}>
        {SPECS.map((spec, i) => (
          <div key={i} style={{ display: 'flex', width: 426, flexShrink: 0, borderLeftWidth: i ? 1 : 0, borderColor: t.border }}>
            <ProblemState {...spec} {...buttons(spec, `state-${i}`)} testId={`state-${i}`} />
          </div>
        ))}
      </div>
      <div style={{ position: 'absolute', left: 0, top: 440, width: 1280, height: 380, borderTopWidth: 1, borderColor: t.border, display: 'flex' }}>
        {ROWS.map((spec, i) => (
          <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 10, width: 400, padding: 24, flexShrink: 0 }}>
            <Label color={t.text} size={13} weight={600}>{['Accounts', 'Machines', 'Checks'][i]}</Label>
            <ProblemRow {...spec} {...buttons(spec, `row-${i}`)} testId={`row-${i}`} />
          </div>
        ))}
      </div>
      <div testId="pressed" style={{ position: 'absolute', left: 24, top: 790 }}><Label color={t.textTertiary} size={11}>{pressed}</Label></div>
      <Toaster />
    </div>
  )
}

/** A row of the Environment panel (`environment/Panel.tsx` `Row`): 8 px inset, a 16 px icon, an 8 px gap, a 14/21 label. */
function PanelRow({ icon, label }: { icon: string; label: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 29, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderRadius: 8 }}>
    <Icon source={icon} size={16} color={t.text} /><Label color={t.text} size={14} lineHeight={21}>{label}</Label>
  </div>
}

/** The Environment panel's failed read in a 288 px panel, on the card it had (left) and flush (right), between the rows it must line up with. */
function ProblemPanels() {
  const t = useTheme()
  const frame = { display: 'flex', flexDirection: 'column', width: 288, padding: 6, gap: 2, borderRadius: 16, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover } as const
  const panel = (testId: string, problem: ProblemProps) => <div testId={testId} style={frame}>
    <Label color={t.textSecondary} size={14} lineHeight={21} style={{ paddingLeft: 8 }}>Environment</Label>
    <ProblemRow {...problem} testId={`${testId}-problem`} />
    <PanelRow icon={N.pencil} label="Changes" />
    <PanelRow icon={N.laptop} label="Local" />
    <PanelRow icon={N.layoutSidebar} label="Editor view" />
  </div>
  return <div style={{ display: 'flex', flexDirection: 'row', gap: 48, padding: 48 }}>
    {panel('panel-before', { title: 'Couldn’t read this branch', body: 'It may have been deleted or moved. Refresh, then try again.', primary: { label: 'Refresh', onClick: () => {} }, detail: 'not found: thread' })}
    {panel('panel-after', { flush: true, title: 'Couldn’t load this branch', body: 'Try again. If it keeps failing, show details and report it.', primary: { label: 'Try again', onClick: () => {} }, detail: 'not found: thread' })}
    {panel('panel-offline', { flush: true, tone: 'neutral', icon: 'offline', title: 'fedora is offline', body: 'Koko keeps trying. Make sure that computer is awake and online.', primary: { label: 'Try again', onClick: () => {} } })}
  </div>
}

export const sections: Record<string, ComponentType> = { problem: Problems, 'problem-panel': ProblemPanels }
