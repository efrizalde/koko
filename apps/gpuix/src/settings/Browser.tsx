// Settings › Browser use: whether agents on this machine may use a browser, the browser itself, and the sites they may
// or may not open. The browser is Koko's own headless Chrome, downloaded when the switch goes on.
import { useEffect, useState } from 'react'
import { siteEntry } from '../../../../packages/koko-client/src/browserTools.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import type { BrowserStatus, BrowserUseSettings } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TokenChip } from '../kit/TokenChip.tsx'
import { N } from '../nav/glyphs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'
import { latestSettings, refreshSettings, updateSettings, useSettings } from './store.ts'

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`

/** What the browser row says and whether it offers a download. */
export function browserInstallCopy(status: BrowserStatus | null): { description: string; status?: string; action?: string } {
  if (!status) return { description: 'Checking…' }
  const name = `Chrome for Testing ${status.version}`
  switch (status.install) {
    case 'unsupported': return { description: 'Google makes no Chrome for this kind of computer, so agents can’t use a browser here. Agents on your other machines can.' }
    case 'installing': return { description: `${name}, ${megabytes(status.download_bytes)}.`, status: status.progress == null ? 'Downloading…' : `Downloading, ${status.progress}%` }
    case 'installed': return { description: `${name}. Koko keeps it apart from your own browser, bookmarks and sign-ins.` }
    case 'failed': return { description: `${name}, ${megabytes(status.download_bytes)}.`, status: status.error ?? 'The download failed.', action: 'Try again' }
    default: return { description: `${name}, ${megabytes(status.download_bytes)}. Koko downloads it when you turn this on.`, action: 'Download' }
  }
}

export function BrowserUse() {
  const connected = useApp(s => s.status === 'open')
  const { settings } = useSettings()
  const [status, setStatus] = useState<BrowserStatus | null>(null)
  const [problem, setProblem] = useState<Error | null>(null)
  const [round, setRound] = useState(0)
  const [busy, setBusy] = useState(false)
  const browser = settings?.browser_use
  const enabled = browser?.enabled ?? false
  // "Always allow" on a card changes settings in the daemon; read them fresh so the sites are current.
  useEffect(() => { if (connected) void refreshSettings() }, [connected])
  useEffect(() => {
    const client = getClient()
    if (!client || !connected) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await client.call('browser.status', {})
        if (!live) return
        setStatus(next)
        setProblem(null)
        if (next.install === 'installing') timer = setTimeout(() => void poll(), 1000)
      } catch (error) {
        if (live) setProblem(asError(error))
      }
    }
    void poll()
    return () => { live = false; clearTimeout(timer) }
  }, [connected, enabled, round])
  if (!settings) return null
  if (problem && !status) return <Section id="browser-access" title="Access"><div style={{ padding: 16 }}><ProblemLine error={problem} action="check the browser" retry={() => setRound(n => n + 1)} testId="browser-problem" /></div></Section>
  const update = (patch: Partial<BrowserUseSettings>) => updateSettings({ browser_use: { enabled, ...latestSettings()?.browser_use, ...patch } })
  const install = async () => {
    setBusy(true)
    try {
      setStatus(await getClient()!.call('browser.setup', { action: 'install' }))
      setRound(n => n + 1)
    } catch (error) {
      toastProblem(error, { action: 'download the browser', retry: () => void install() })
    } finally {
      setBusy(false)
    }
  }
  const copy = browserInstallCopy(status)
  const unsupported = status?.install === 'unsupported'
  const allowed = browser?.allowed_sites ?? [], blocked = browser?.blocked_sites ?? []
  return <>
    <Section id="browser-access" title="Access">
      <Row searchId="browser-enabled" title="Let agents use a browser" description="Agents can open web pages, read them, and click and type in them. Each chat gets its own private browser, which you can watch, take over or stop." dimmed={unsupported}>
        <Switch testId="browser-enabled" aria-label="Let agents use a browser" checked={enabled && !unsupported} disabled={unsupported} onCheckedChange={checked => void update({ enabled: checked })} />
      </Row>
      <Row searchId="browser-install" title="Browser" description={copy.description} status={copy.status}>
        {status?.install === 'installed' ? <Installed /> : copy.action && <Button testId="browser-install" size="sm" busy={busy} disabled={busy} label={copy.action} onClick={() => void install()}>{copy.action}</Button>}
      </Row>
      <Row searchId="browser-asks" title="When agents ask first" description="This follows each chat’s permission mode. Full access never asks. Approve for me asks before a step that sends, publishes or deletes something. Other modes also ask before the first page of each site. When a page needs a password, you type it into Koko and the agent never sees it. Card numbers and payments are always left to you." />
    </Section>
    <Section id="browser-sites" title="Sites">
      <Row searchId="browser-allowed" title="Sites allowed without asking" description={allowed.length ? 'Agents open these without asking. Steps that send or delete something still ask.' : 'None yet. Choose “Always allow” when an agent asks to open a site, or add one here.'} wrap>
        <Sites kind="allowed" sites={allowed} save={sites => update({ allowed_sites: sites })} />
      </Row>
      <Row searchId="browser-blocked" title="Blocked sites" description="No page opens or loads anything from these sites or their subdomains, in any permission mode." wrap>
        <Sites kind="blocked" sites={blocked} save={sites => update({ blocked_sites: sites })} />
      </Row>
    </Section>
  </>
}

function Installed() {
  const t = useTheme()
  return <div role="status" aria-label="Installed" style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}><Icon source={N.check} size={14} color={t.v('--success')} /><Label color={t.textSecondary} size={12} lineHeight={16}>Installed</Label></div>
}

/** The sites on one list, and a field that adds to it. */
function Sites({ kind, sites, save }: { kind: 'allowed' | 'blocked'; sites: string[]; save: (sites: string[]) => Promise<unknown> }) {
  const t = useTheme()
  const [text, setText] = useState('')
  const [invalid, setInvalid] = useState(false)
  const add = () => {
    if (!text.trim()) return
    const site = siteEntry(text)
    if (!site) { setInvalid(true); return }
    setText('')
    if (!sites.includes(site)) void save([...sites, site].sort())
  }
  const label = kind === 'allowed' ? 'Site to allow' : 'Site to block'
  return <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8, width: 300 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
      <TextField testId={`browser-${kind}-input`} label={label} size="sm" value={text} invalid={invalid} placeholder="example.com" onChange={value => { setText(value); setInvalid(false) }} onSubmit={add} shell={{ flexGrow: 1 }} />
      <Button testId={`browser-${kind}-add`} size="sm" disabled={!text.trim()} onClick={add}>Add</Button>
    </div>
    {invalid && <Label color={t.v('--destructive')} size={12} lineHeight={16}>Enter a site, like example.com</Label>}
    {sites.length > 0 && <div testId={`browser-${kind}`} style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6 }}>
      {sites.map(site => <TokenChip key={site} testId={`browser-${kind}-chip-${site}`} removeTestId={`browser-${kind}-${site}`} removeLabel={kind === 'allowed' ? `Stop allowing ${site}` : `Unblock ${site}`} onRemove={() => void save(sites.filter(item => item !== site))}>{site}</TokenChip>)}
    </div>}
  </div>
}
