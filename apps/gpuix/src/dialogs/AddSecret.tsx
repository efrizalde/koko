// "Add a secret to this workspace": the person's own masked prompt, opened from the
// palette. The value lives in a ref until the daemon writes it to the env file
// (`secrets.add`); it is cleared on save, cancel, and unmount, and never stored,
// logged, or shown back. The target is checked as the name and file change
// (`secrets.target`, no value), so a tracked or unignored file is refused with
// guidance before anything is written.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import type { SecretsTargetResult } from '../../../../packages/koko-client/src/types.ts'
import { SECRET_REQUEST_COPY } from '../../../../packages/koko-client/src/secretRequest.ts'
import { Button } from '../kit/Button.tsx'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { FieldShell, TextField } from '../kit/Field.tsx'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { problemLine } from '../problems/describe.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toast } from '../shell/toasts.tsx'
import { projectClient, projectClientOrNull, threadClient, threadClientOrNull, useApp, useProjectLive, useThreadLive } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { addSecretSpoken } from './addSecretSpoken.ts'

const NAME_RULE = /^[A-Z_][A-Z0-9_]*$/

export function AddSecret({ threadId, projectId, close }: { threadId?: string; projectId?: string; close: () => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog onClose={() => { if (!busy) close() }} width={480} testId="add-secret">
      <AddSecretSheet threadId={threadId} projectId={projectId} close={close} busy={busy} setBusy={setBusy} />
    </Dialog>
  )
}

function AddSecretSheet({ threadId, projectId, close, busy, setBusy }: { threadId?: string; projectId?: string; close: () => void; busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTheme()
  const exit = useDialogClose()
  const dismiss = () => (exit ? exit() : close())
  const workspace = threadId ? { thread_id: threadId } : { project_id: projectId }
  const projectName = useApp((s) => {
    const id = threadId ? s.threads.find((x) => x.id === threadId)?.project_id : projectId
    return s.projects.find((p) => p.id === id)?.name ?? ''
  })
  const value = useRef('')
  useEffect(() => () => { value.current = '' }, [])
  const [name, setName] = useState('')
  const [file, setFile] = useState('.env')
  const [revealed, setRevealed] = useState(false)
  const [focused, setFocused] = useState(false)
  const [hasValue, setHasValue] = useState(false)
  const [error, setError] = useState('')
  const { renderer } = useGpuix()
  const valueInput = useRef<PublicInstance | null>(null)
  const editMenu = useEditMenu({ value: () => value.current, disabled: busy, secure: !revealed, testId: 'add-secret-value', elementId: () => valueInput.current?.id ?? null, focus: () => { if (valueInput.current) renderer?.focusElement?.(valueInput.current.id) } })
  const [checkState, setCheckState] = useState<{ key: string; check: SecretsTargetResult | { error: string } } | null>(null)
  const [savingName, setSavingName] = useState('')
  const valid = NAME_RULE.test(name)
  const threadLive = useThreadLive(threadId), projectLive = useProjectLive(threadId ? null : projectId)
  const live = threadLive && projectLive

  useEffect(() => {
    const client = threadId ? threadClientOrNull(threadId) : projectClientOrNull(projectId)
    if (!client || !valid || !file.trim()) { setCheckState(null); return }
    const key = `${name}\n${file.trim()}`
    let alive = true
    const timer = setTimeout(() => {
      client.call('secrets.target', { ...workspace, env_key: name, file: file.trim() })
        .then((result) => { if (alive) setCheckState({ key, check: result }) })
        .catch((e) => { if (alive) setCheckState({ key, check: { error: problemLine(e, { action: 'check that file' }) } }) })
    }, 200)
    return () => { alive = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, file, valid, threadId, projectId, live])

  const check = checkState?.key === `${name}\n${file.trim()}` ? checkState.check : null
  const result = check && !('error' in check) ? check : null
  const blocked = !check || (!!check && 'error' in check) || !!result?.tracked || (!!result && !result.ignored)
  const message = !valid || !check ? null
    : check && 'error' in check ? check.error
    : result?.tracked ? `Git tracks ${file.trim()}, so it can't hold a key. Choose another file.`
    : result && !result.ignored ? `Git doesn't ignore ${file.trim()} yet. Add it to .gitignore, then save.`
    : result?.replaces ? `${result.file} already has ${name}. Saving replaces it.`
    : `Saves to ${result?.file}, which Git ignores.`
  const failing = (!!check && 'error' in check) || !!result?.tracked || (!!result && !result.ignored)

  const save = async () => {
    if (busy || !valid || !hasValue || blocked) return
    setBusy(true); setSavingName(name); setError('')
    try {
      const client = threadId ? threadClient(threadId) : projectClient(projectId)
      if (!client) throw new Error('Reconnect and try again.')
      const stored = await client.call('secrets.add', { ...workspace, env_key: name, value: value.current, file: file.trim() })
      value.current = ''; setHasValue(false)
      toast.success(`Saved ${stored.env_key} to ${stored.file}`, stored.replaced ? { description: 'It replaced the current value.' } : undefined)
      dismiss()
    } catch (e) {
      setBusy(false)
      setError(problemSentence(e, { action: 'save the secret' }))
    }
  }

  const spoken = addSecretSpoken({ error, busy, savingName, invalidName: !!name && !valid, message })
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 16 }}>
      <div role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={17} lineHeight={22} weight={600}>Add a secret</Label>
        <Label color={t.textSecondary} size={12.5} lineHeight={17}>{projectName ? `For ${projectName}. ` : ''}{SECRET_REQUEST_COPY.footnote}</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16}>Variable name</Label>
        <TextField
          label="Variable name" testId="add-secret-name" mono autoFocus value={name} invalid={!!name && !valid} width="100%"
          onChange={(v) => { setName(v.toUpperCase()); setError('') }}
          leading={<Label color={t.textTertiary} size={12.5} font={FONT_MONO}>$</Label>}
          placeholder="STRIPE_SECRET_KEY"
        />
        {!!name && !valid && <Label color={t.red} size={12} lineHeight={17}>Use capital letters, digits and underscores, and do not start with a digit.</Label>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16}>Env file</Label>
        <TextField label="Env file" testId="add-secret-file" mono value={file} width="100%" onChange={(v) => { setFile(v); setError('') }} placeholder=".env" />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16}>Value</Label>
        <FieldShell size="lg" focused={focused} style={{ paddingRight: 4 }} trailing={
          <Button variant="ghost" size="sm" testId="add-secret-reveal" label={revealed ? 'Hide value' : 'Show value'} onClick={() => setRevealed((v) => !v)}>{revealed ? 'Hide' : 'Show'}</Button>
        }>
          <div onAuxClick={editMenu.onAuxClick} style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0, height: '100%' }}>
          <input ref={valueInput} {...{ secure: !revealed, spellcheck: false, autocomplete: 'off' }} testId="add-secret-value" aria-label="Secret value" readOnly={busy} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={(e) => { value.current = e.value ?? ''; setHasValue(!!value.current); setError('') }} onSubmit={() => void save()} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, height: '100%', borderWidth: 0, fontSize: 14, color: t.text, backgroundColor: 'rgba(0, 0, 0, 0)' }} />
          </div>
        </FieldShell>
        {editMenu.menu}
      </div>
      {message && <Label color={failing ? t.red : t.textTertiary} size={12} lineHeight={17}>{message}</Label>}
      {error && <Label color={t.red} size={12} lineHeight={17}>{error}</Label>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button testId="add-secret-cancel" variant="secondary" disabled={busy} onClick={dismiss}>Cancel</Button>
        <Button testId="add-secret-save" variant="primary" disabled={busy || !valid || !hasValue || blocked} onClick={() => void save()}>{busy ? 'Saving…' : result?.replaces ? 'Replace' : 'Save securely'}</Button>
      </div>
    </div>
  )
}
