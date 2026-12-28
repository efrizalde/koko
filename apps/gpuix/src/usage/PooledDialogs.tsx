import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import type { MachineUsageStatus, ModelMapping, ModelPrice, ProviderKind, ProviderLimits, QuotaSourceInput, QuotaSourceView, Settings } from '../../../../packages/koko-client/src/types.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { PROVIDER_NAMES, limitLabel, updatedAgo } from '@/lib/providerUsage'
import { getClient } from '../state.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Select } from '../kit/Select.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { setSettings } from '../settings/store.ts'
import { column, row } from './controls.tsx'
import { pricingSpoken, quotaSpoken, redeemSpoken } from './usageDialogsSpoken.ts'

function Announcer({ testId, label, attempt = 0 }: { testId: string; label: string; attempt?: number }) {
  return <div key={attempt} testId={testId} role="status" aria-live="polite" aria-label={label} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

/** Retry disables itself while loading, so its focus would drop. Hand it to the
 * replacement primary on success, or back to Retry on failure, once loading settles. */
function useRetryFocus(ready: boolean) {
  const { renderer } = useGpuix()
  const retryRef = useRef<PublicInstance | null>(null)
  const primaryRef = useRef<PublicInstance | null>(null)
  const [target, setTarget] = useState<'retry' | 'primary' | null>(null)
  useEffect(() => {
    if (!target || !ready) return
    const element = target === 'retry' ? retryRef.current : primaryRef.current
    if (element) renderer?.focusElement?.(element.id)
    setTarget(null)
  }, [ready, renderer, target])
  return { retryRef, primaryRef, focusAfterRetry: (ok: boolean) => setTarget(ok ? 'primary' : 'retry') }
}

function Footer({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>{children}</div>
}

function Body({ children }: { children: ReactNode }) {
  return <div style={{ ...column, gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 8 }}>{children}</div>
}

const numeric = (value: string) => value.replace(/[^0-9.]/g, '')
const parsePrice = (value: string): number | null => {
  if (!value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

/** Where a pooled card's numbers came from: each machine, its freshness, and the freshest reading's home. */
export function PooledDialog({ entry, accountName, machines, onClose }: { entry: ProviderLimits; accountName: string; machines: MachineUsageStatus[]; onClose: () => void }) {
  const t = useTheme()
  const now = Date.now()
  const contributors = (entry.pooled_from ?? []).map((name) => ({ name, status: machines.find((machine) => machine.name === name) }))
  return <Dialog testId="usage-pooled" onClose={onClose}>
    <DialogHeader title={accountName} description="This account is signed in on more than one machine. Each window shows the freshest reading; the machines below contributed." onClose={onClose} />
    <Body>
      {contributors.map(({ name, status }) => <div key={name} style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
        <Label color={t.text} size={13}>{name}</Label>
        <Label color={status?.stale ? t.warning : t.textSecondary} size={12}>{status ? status.stale ? `Last seen ${updatedAgo(status.updated_at, now) ?? 'earlier'} · stale` : 'Live' : 'Live'}</Label>
      </div>)}
      {entry.machine_name && <Label color={t.textSecondary} size={12} lineHeight={18}>{`Freshest reading from ${entry.machine_name}${entry.updated_at ? `, ${updatedAgo(entry.updated_at, now)}` : ''}.`}</Label>}
      {entry.reset_credits && entry.reset_credits.available > 0 && <Label color={t.textSecondary} size={12}>{`${entry.reset_credits.available} banked reset ${entry.reset_credits.available === 1 ? 'credit' : 'credits'} on this account.`}</Label>}
    </Body>
    <Footer><Button testId="usage-pooled-close" size="lg" onClick={onClose}>Done</Button></Footer>
  </Dialog>
}

/** Spend one banked reset credit. The confirm names the account and the window; the provider's answer shows verbatim. */
export function RedeemDialog({ entry, accountName, onDone, onClose }: { entry: ProviderLimits; accountName: string; onDone: () => void; onClose: () => void }) {
  const t = useTheme()
  const windows = entry.limits.map((limit) => ({ name: limit.name ?? limitLabel(limit), label: limitLabel(limit) }))
  const [windowName, setWindowName] = useState(windows[0]?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [answer, setAnswer] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [using, setUsing] = useState<string | null>(null)
  const busyRef = useRef(false)
  const chosen = windows.find((window) => window.name === windowName)
  const run = async () => {
    const client = getClient()
    if (!client || !chosen || busyRef.current) return
    busyRef.current = true
    setUsing(chosen.label)
    setBusy(true)
    setAnswer(null)
    setFailed(false)
    try {
      const result = await client.call('usage.reset_credit.redeem', { provider: { kind: entry.provider, instance: entry.instance ?? 'default' }, window: chosen.name, confirm: true })
      setAnswer(result.message)
      setFailed(false)
      onDone()
    } catch (error) {
      setAnswer(asError(error).message)
      setFailed(true)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  return <Dialog testId="usage-redeem" canClose={() => !busyRef.current} onClose={() => { if (!busyRef.current) onClose() }}>
    <Announcer testId="usage-redeem-announcer" label={redeemSpoken({ accountName, using, answer })} />
    <DialogHeader title="Use a reset credit?" description={`This spends one banked reset credit for ${accountName} on the ${chosen?.label ?? ''} window. It cannot be undone.`} onClose={() => { if (!busyRef.current) onClose() }} />
    <Body>
      {windows.length > 1 && <Segmented aria-label="Window" value={windowName} options={windows.map((window) => ({ value: window.name, label: window.label }))} onChange={(value) => { if (!busyRef.current) setWindowName(value) }} busy={busy} testId="usage-redeem-window" />}
      {answer && <Label color={failed ? t.red : t.text} size={13} lineHeight={19}>{answer}</Label>}
    </Body>
    <Footer>
      <Button testId="usage-redeem-cancel" size="lg" disabled={busy} onClick={() => { if (!busyRef.current) onClose() }}>{answer && !failed ? 'Done' : 'Cancel'}</Button>
      {(!answer || failed) && <Button testId="usage-redeem-confirm" size="lg" variant="primary" busy={busy} busyLabel={null} disabled={busy || !chosen} onClick={() => void run()}>Use reset</Button>}
    </Footer>
  </Dialog>
}

/** Custom per-model prices and model mappings. Prices mark totals as API-equivalent estimates. */
export function PricingDialog({ focusModel, models, onSaved, onClose }: { focusModel?: string; models: string[]; onSaved: () => void; onClose: () => void }) {
  const t = useTheme()
  const [doc, setDoc] = useState<Settings | null>(null)
  const [prices, setPrices] = useState<ModelPrice[]>([])
  const [mappings, setMappings] = useState<ModelMapping[]>([])
  const [model, setModel] = useState(focusModel ?? '')
  const [input, setInput] = useState('')
  const [output, setOutput] = useState('')
  const [cacheRead, setCacheRead] = useState('')
  const [cacheWrite, setCacheWrite] = useState('')
  const [cacheWrite1h, setCacheWrite1h] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const busyRef = useRef(false)
  const loadingRef = useRef(false)
  const retryingRef = useRef(false)
  const { retryRef, primaryRef, focusAfterRetry } = useRetryFocus(!loading)
  const announce = () => setAttempt((current) => current + 1)
  const fail = (message: string) => { setError(message); setResult(null); announce() }
  const succeed = (message: string) => { setError(null); setResult(message); announce() }
  const clearEdit = () => { setError(null); setResult(null) }
  const load = async (fromRetry = false) => {
    const client = getClient()
    if (!client || loadingRef.current || busyRef.current) return
    loadingRef.current = true
    if (fromRetry) retryingRef.current = true
    setLoading(true)
    setError(null)
    setResult(null)
    try {
      const settings = await client.call('settings.get', {})
      setLoadFailed(false)
      setDoc(settings)
      setPrices(settings.usage?.model_prices ?? [])
      setMappings(settings.usage?.model_mappings ?? [])
      if (fromRetry) focusAfterRetry(true)
    } catch (e) {
      setLoadFailed(true)
      fail(asError(e).message)
      if (fromRetry) focusAfterRetry(false)
    } finally {
      loadingRef.current = false
      retryingRef.current = false
      setLoading(false)
    }
  }
  useEffect(() => { void load() }, [])
  const addPrice = () => {
    if (busyRef.current || !doc) return
    const inputPrice = parsePrice(input)
    const outputPrice = parsePrice(output)
    if (!model.trim() || inputPrice === null || outputPrice === null) { fail('A price needs a model, an input price, and an output price.'); return }
    const price: ModelPrice = { model: model.trim(), input_per_million: inputPrice, output_per_million: outputPrice }
    const read = parsePrice(cacheRead)
    const write = parsePrice(cacheWrite)
    const write1h = parsePrice(cacheWrite1h)
    if (read !== null) price.cache_read_per_million = read
    if (write !== null) price.cache_write_per_million = write
    if (write1h !== null) price.cache_write_1h_per_million = write1h
    setPrices((current) => [...current.filter((entry) => entry.model !== price.model), price])
    succeed(`Price for ${price.model} added.`)
  }
  const addMapping = () => {
    if (busyRef.current || !doc) return
    if (!from.trim() || !to.trim()) { fail('A mapping needs both model ids.'); return }
    setMappings((current) => [...current.filter((entry) => entry.from !== from.trim()), { from: from.trim(), to: to.trim() }])
    succeed(`Mapping ${from.trim()} to ${to.trim()} added.`)
    setFrom('')
    setTo('')
  }
  const save = async () => {
    const client = getClient()
    if (!client || !doc || busyRef.current) return
    busyRef.current = true
    setError(null)
    setResult(null)
    setBusy(true)
    try {
      const saved = await client.call('settings.update', { settings: { ...doc, usage: { ...doc.usage, model_prices: prices, model_mappings: mappings } }, base: doc })
      setSettings(saved)
      onSaved()
      onClose()
    } catch (e) {
      fail(asError(e).message)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const locked = busy || loading || !doc
  const unpriced = models.filter((candidate) => !prices.some((price) => price.model === candidate))
  return <Dialog testId="usage-pricing" width={560} canClose={() => !busyRef.current && !retryingRef.current} onClose={() => { if (!busyRef.current && !retryingRef.current) onClose() }}>
    <Announcer testId="usage-pricing-announcer" attempt={attempt} label={pricingSpoken({ loading, busy, error, result })} />
    <DialogHeader title="Model prices" description="Prices are USD per million tokens. Totals priced this way are API-equivalent estimates. A mapping counts one model's usage toward another's totals." onClose={() => { if (!busyRef.current && !retryingRef.current) onClose() }} />
    <Body>
      {error && <Label color={t.red} size={12} lineHeight={18}>{error}</Label>}
      {prices.length > 0 && <div style={{ ...column, gap: 8 }}>
        {prices.map((price) => <div key={price.model} style={{ ...column, gap: 2 }}>
          <div style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
            <Label color={t.text} size={13} truncate>{price.model}</Label>
            <Button testId={`usage-price-remove-${price.model}`} variant="ghost" disabled={locked} onClick={() => { setPrices((current) => current.filter((entry) => entry.model !== price.model)); succeed(`Price for ${price.model} removed.`) }}>Remove</Button>
          </div>
          <Label color={t.textSecondary} size={12}>{`$${price.input_per_million} in · $${price.output_per_million} out${price.cache_read_per_million !== undefined ? ` · $${price.cache_read_per_million} cache read` : ''}${price.cache_write_per_million !== undefined ? ` · $${price.cache_write_per_million} cache write` : ''}${price.cache_write_1h_per_million !== undefined ? ` · $${price.cache_write_1h_per_million} cache write 1h` : ''}`}</Label>
        </div>)}
      </div>}
      <div style={{ ...column, gap: 8 }}>
        <Label color={t.text} size={13} weight={600}>Add a price</Label>
        {unpriced.length > 0 && <div style={{ ...row, flexWrap: 'wrap', gap: 6 }}>{unpriced.slice(0, 6).map((candidate) => <Button key={candidate} variant={model === candidate ? 'primary' : 'secondary'} disabled={locked} onClick={() => { clearEdit(); setModel(candidate) }}>{candidate}</Button>)}</div>}
        <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Model</Label><TextField label="Model" testId="usage-price-model" disabled={locked} value={model} onChange={(value) => { clearEdit(); setModel(value) }} placeholder="model-id" /></div>
        <div style={{ ...row, gap: 8 }}>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Input / 1M</Label><TextField label="Input / 1M" testId="usage-price-input" disabled={locked} value={input} onChange={(value) => { clearEdit(); setInput(numeric(value)) }} placeholder="0.00" width={140} /></div>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Output / 1M</Label><TextField label="Output / 1M" testId="usage-price-output" disabled={locked} value={output} onChange={(value) => { clearEdit(); setOutput(numeric(value)) }} placeholder="0.00" width={140} /></div>
        </div>
        <div style={{ ...row, gap: 8 }}>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Cache read / 1M</Label><TextField label="Cache read / 1M" testId="usage-price-cache-read" disabled={locked} value={cacheRead} onChange={(value) => { clearEdit(); setCacheRead(numeric(value)) }} placeholder="Input price" width={140} /></div>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Cache write / 1M</Label><TextField label="Cache write / 1M" testId="usage-price-cache-write" disabled={locked} value={cacheWrite} onChange={(value) => { clearEdit(); setCacheWrite(numeric(value)) }} placeholder="Input price" width={140} /></div>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Cache write 1h / 1M</Label><TextField label="Cache write 1h / 1M" testId="usage-price-cache-write-1h" disabled={locked} value={cacheWrite1h} onChange={(value) => { clearEdit(); setCacheWrite1h(numeric(value)) }} placeholder="Cache write" width={140} /></div>
        </div>
        <div style={row}><Button testId="usage-price-add" disabled={locked} onClick={addPrice}>Add price</Button></div>
      </div>
      {mappings.length > 0 && <div style={{ ...column, gap: 8 }}>
        {mappings.map((mapping) => <div key={mapping.from} style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
          <Label color={t.text} size={13}>{`${mapping.from} → ${mapping.to}`}</Label>
          <Button testId={`usage-mapping-remove-${mapping.from}`} variant="ghost" disabled={locked} onClick={() => { setMappings((current) => current.filter((entry) => entry.from !== mapping.from)); succeed(`Mapping ${mapping.from} to ${mapping.to} removed.`) }}>Remove</Button>
        </div>)}
      </div>}
      <div style={{ ...column, gap: 8 }}>
        <Label color={t.text} size={13} weight={600}>Map a model</Label>
        <div style={{ ...row, gap: 8, alignItems: 'flex-end' }}>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>From model</Label><TextField label="From model" testId="usage-mapping-from" disabled={locked} value={from} onChange={(value) => { clearEdit(); setFrom(value) }} placeholder="preview-model" width={200} /></div>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Count as</Label><TextField label="Count as" testId="usage-mapping-to" disabled={locked} value={to} onChange={(value) => { clearEdit(); setTo(value) }} placeholder="release-model" width={200} /></div>
          <Button testId="usage-mapping-add" disabled={locked} onClick={addMapping}>Add mapping</Button>
        </div>
      </div>
    </Body>
    <Footer>
      <Button testId="usage-pricing-cancel" size="lg" disabled={busy || (loading && loadFailed)} onClick={() => { if (!busyRef.current && !retryingRef.current) onClose() }}>Cancel</Button>
      {!doc && loadFailed
        ? <Button ref={retryRef} testId="usage-pricing-retry" size="lg" variant="primary" busy={loading} busyLabel={null} disabled={loading || busy} onClick={() => void load(true)}>Retry</Button>
        : <Button ref={primaryRef} testId="usage-pricing-save" size="lg" variant="primary" busy={busy} busyLabel={null} disabled={locked} onClick={() => void save()}>Save prices</Button>}
    </Footer>
  </Dialog>
}

const PROVIDER_OPTIONS = Object.entries(PROVIDER_NAMES).map(([value, label]) => ({ value, label }))

/** HTTP quota sources: extra limit windows from the user's own endpoint, bound to one account. */
export function QuotaSourcesDialog({ onChanged, onClose }: { onChanged: () => void; onClose: () => void }) {
  const t = useTheme()
  const [sources, setSources] = useState<QuotaSourceView[]>([])
  const [status, setStatus] = useState<Record<string, { ok: boolean; error?: string; updated_at?: string }>>({})
  const [editing, setEditing] = useState<QuotaSourceInput | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [action, setAction] = useState<{ kind: 'saving' | 'removing'; name: string } | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const busyRef = useRef(false)
  const loadingRef = useRef(false)
  const retryingRef = useRef(false)
  const { retryRef, primaryRef, focusAfterRetry } = useRetryFocus(!loading)
  const announce = () => setAttempt((current) => current + 1)
  const fail = (message: string) => { setError(message); setResult(null); announce() }
  const clearEdit = () => { setError(null); setResult(null) }
  const load = async (fromRetry = false): Promise<boolean> => {
    const client = getClient()
    if (!client || loadingRef.current) return false
    loadingRef.current = true
    if (fromRetry) retryingRef.current = true
    setLoading(true)
    setError(null)
    setResult(null)
    try {
      const result = await client.call('usage.quota_sources.get', {})
      setSources(result.sources)
      setStatus(Object.fromEntries((result.status ?? []).map((entry) => [entry.id, entry])))
      setLoaded(true)
      setLoadFailed(false)
      setError(null)
      if (fromRetry) focusAfterRetry(true)
      return true
    } catch (e) {
      setLoaded(false)
      setLoadFailed(true)
      fail(asError(e).message)
      if (fromRetry) focusAfterRetry(false)
      return false
    } finally {
      loadingRef.current = false
      retryingRef.current = false
      setLoading(false)
    }
  }
  useEffect(() => { void load() }, [])
  const saveAll = async (next: QuotaSourceInput[], nextAction: { kind: 'saving' | 'removing'; name: string }, resultLine: string) => {
    const client = getClient()
    if (!client || busyRef.current || loadingRef.current || !loaded) return
    busyRef.current = true
    setAction(nextAction)
    setError(null)
    setResult(null)
    setBusy(true)
    try {
      await client.call('usage.quota_sources.set', { sources: next })
      setEditing(null)
      if (await load()) { setResult(resultLine); announce() }
      onChanged()
    } catch (e) {
      fail(asError(e).message)
    } finally {
      busyRef.current = false
      setAction(null)
      setBusy(false)
    }
  }
  const asInput = (source: QuotaSourceView): QuotaSourceInput => ({ id: source.id, name: source.name, url: source.url, provider: source.provider, instance: source.instance })
  const saveEditing = () => {
    if (!editing) return
    if (!editing.name.trim() || !editing.url.trim()) { fail('A quota source needs a name and a URL.'); return }
    const others = sources.filter((source) => source.id !== editing.id).map(asInput)
    void saveAll([...others, editing], { kind: 'saving', name: editing.name.trim() }, `Quota source ${editing.name.trim()} saved.`)
  }
  const remove = (source: QuotaSourceView) => void saveAll(sources.filter((entry) => entry.id !== source.id).map(asInput), { kind: 'removing', name: source.name }, `Quota source ${source.name} removed.`)
  const now = Date.now()
  const failing = sources.find((source) => status[source.id] && !status[source.id].ok)
  const health = failing ? `${failing.name}: ${status[failing.id].error ?? 'Could not read this source.'}` : null
  const locked = busy || loading || !loaded
  return <Dialog testId="usage-quota-sources" width={560} canClose={() => !busyRef.current && !retryingRef.current} onClose={() => { if (!busyRef.current && !retryingRef.current) onClose() }}>
    <Announcer testId="usage-quota-announcer" attempt={attempt} label={quotaSpoken({ loading, action, error, result, health: result ? health : null })} />
    <DialogHeader title="Quota sources" description="An HTTPS or HTTP endpoint returning versioned account windows. Its windows join the bound account's card." onClose={() => { if (!busyRef.current && !retryingRef.current) onClose() }} />
    <Body>
      {error && <Label color={t.red} size={12} lineHeight={18}>{error}</Label>}
      {loaded && sources.length === 0 && !editing && <Label color={t.textSecondary} size={13} lineHeight={19}>No quota sources yet. Add one to fold another service's limits into an account card.</Label>}
      {sources.map((source) => {
        const health = status[source.id]
        return <div key={source.id} style={{ ...column, gap: 4, paddingTop: 8, paddingBottom: 8, borderTopWidth: 1, borderColor: t.border }}>
          <div style={{ ...row, justifyContent: 'space-between', gap: 12 }}>
            <Label color={t.text} size={13} weight={500}>{source.name}</Label>
            <div style={row}>
              <Button testId={`usage-quota-edit-${source.id}`} variant="ghost" disabled={locked} onClick={() => { clearEdit(); setEditing(asInput(source)) }}>Edit</Button>
              <Button testId={`usage-quota-remove-${source.id}`} variant="ghost" disabled={locked} onClick={() => remove(source)}>Remove</Button>
            </div>
          </div>
          <Label color={t.textSecondary} size={12}>{`${PROVIDER_NAMES[source.provider] ?? source.provider}${source.instance ? ` · ${source.instance}` : ''} · ${source.url}`}</Label>
          {health && (health.ok
            ? <Label color={t.textSecondary} size={12}>{`Reading windows${health.updated_at ? ` · updated ${updatedAgo(health.updated_at, now)}` : ''}`}</Label>
            : <Label color={t.red} size={12} lineHeight={18}>{health.error ?? 'Could not read this source.'}</Label>)}
        </div>
      })}
      {editing && <div style={{ ...column, gap: 8, paddingTop: 8, borderTopWidth: 1, borderColor: t.border }}>
        <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Name</Label><TextField label="Name" testId="usage-quota-name" disabled={locked} value={editing.name} onChange={(name) => { clearEdit(); setEditing({ ...editing, name }) }} placeholder="Team quota" /></div>
        <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>URL</Label><TextField label="URL" testId="usage-quota-url" disabled={locked} value={editing.url} onChange={(url) => { clearEdit(); setEditing({ ...editing, url }) }} placeholder="https://example.com/quota" /></div>
        <div style={{ ...row, gap: 8, alignItems: 'flex-end' }}>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Provider</Label><Select label="Provider" testId="usage-quota-provider" disabled={locked} options={PROVIDER_OPTIONS} value={editing.provider} onValueChange={(provider) => { clearEdit(); setEditing({ ...editing, provider: provider as ProviderKind }) }} width={180} /></div>
          <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Account instance (optional)</Label><TextField label="Account instance (optional)" testId="usage-quota-instance" disabled={locked} value={editing.instance ?? ''} onChange={(instance) => { clearEdit(); setEditing({ ...editing, instance: instance || undefined }) }} placeholder="Default account" width={200} /></div>
        </div>
        <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={11}>Bearer token (optional)</Label><TextField label="Bearer token (optional)" testId="usage-quota-bearer" disabled={locked} value={editing.bearer ?? ''} onChange={(bearer) => { clearEdit(); setEditing({ ...editing, bearer }) }} placeholder={sources.find((source) => source.id === editing.id)?.has_bearer ? 'Stored, type to replace' : 'None'} /></div>
        <div style={row}>
          <Button testId="usage-quota-save" variant="primary" busy={busy} busyLabel={null} disabled={locked} onClick={saveEditing}>Save source</Button>
          <Button testId="usage-quota-cancel-edit" variant="ghost" disabled={busy} onClick={() => { if (!busyRef.current) { clearEdit(); setEditing(null) } }}>Cancel</Button>
        </div>
      </div>}
    </Body>
    <Footer>
      {!editing && !loaded && loadFailed
        ? <Button ref={retryRef} testId="usage-quota-retry" size="lg" variant="primary" busy={loading} busyLabel={null} disabled={loading || busy} onClick={() => void load(true)}>Retry</Button>
        : !editing && <Button ref={primaryRef} testId="usage-quota-add" size="lg" disabled={locked} onClick={() => { clearEdit(); setEditing({ name: '', url: '', provider: 'codex' }) }}>Add source</Button>}
      <Button testId="usage-quota-close" size="lg" disabled={busy || (loading && loadFailed)} onClick={() => { if (!busyRef.current && !retryingRef.current) onClose() }}>Done</Button>
    </Footer>
  </Dialog>
}
