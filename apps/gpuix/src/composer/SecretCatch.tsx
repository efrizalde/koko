// The pasted-secret strip (spec `cards/spec.md` §4): a tray above the composer that appears when text inserted into the
// composer looks like an API key. "Store privately" opens the name form; "Keep as text" lets the text stay. Nothing is sent or
// saved as a draft until a choice is made, and the value never leaves this process except to the daemon's `secrets.store`.
//
// Several pasted keys queue behind the one strip and resolve one at a time; the detection line names how many
// are still held, so no second strip or badge repeats it. Two states in one `TrayFrame` (the composer tray's
// grammar): the detection line, and the form that names the variable and
// picks the file. The form checks the target as the name and file change (`secrets.target`, no value), so "Replace" and the
// `.gitignore` line say what will happen before it does.
import { problemSentence } from '../problems/sentence.ts'
import { problemLine } from '../problems/describe.ts'
import { useEffect, useRef, useState } from 'react'
import type { SecretsTargetResult } from '../../../../packages/koko-client/src/types.ts'
import { toEnvName, type SecretMatch } from './secretCatcher.ts'
import { secretCatchCheckKey, secretCatchSpoken } from './secretCatchSpoken.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { Icon } from '../icons.tsx'
import { G } from './glyphs.ts'
import { PickerItem, PickerMenu } from './Menu.tsx'
import { TrayFrame } from './Tray.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { projectClient, projectClientOrNull, threadClient, threadClientOrNull, useProjectLive, useThreadLive } from '../state.ts'

/** What the strip stores into: the open thread, or the project's folder for a chat that has not started. */
export interface SecretWorkspace { thread_id?: string; project_id?: string; machine_id?: string }
const workspaceClient = (workspace: SecretWorkspace) => workspace.thread_id ? threadClient(workspace.thread_id, workspace.machine_id) : projectClient(workspace.project_id, workspace.machine_id)
/** The checks run while the form is open: `null` while the machine is away, and they run again once it is back. */
const workspaceClientOrNull = (workspace: SecretWorkspace) => workspace.thread_id ? threadClientOrNull(workspace.thread_id, workspace.machine_id) : projectClientOrNull(workspace.project_id, workspace.machine_id)
/** Machine identity picks the client only; the daemon params name the thread or project on that machine. */
const workspaceParams = (workspace: SecretWorkspace) => workspace.thread_id ? { thread_id: workspace.thread_id } : { project_id: workspace.project_id }

export const CATCH_FILES = ['.env.local', '.env'] as const
const NAME_RULE = /^[A-Z_][A-Z0-9_]*$/

export interface StoredSecret { name: string; file: string; gitignoreUpdated: boolean }

/** The detection line: "Looks like an API key." */
export function SecretDetected({ match, heldCount = 1, workspace, onStore, onKeep }: { match: SecretMatch; heldCount?: number; workspace: SecretWorkspace | null; onStore: () => void; onKeep: () => void }) {
  const t = useTheme()
  return (
    <TrayFrame testId="secret-catch">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, minHeight: 32, paddingLeft: 4 }}>
        <Icon source={G.key} size={14} color={t.textSecondary} />
        <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ flexShrink: 0 }}>{heldCount > 1 ? `Looks like ${heldCount} API keys.` : 'Looks like an API key.'}</Label>
        <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{workspace ? `${capitalize(match.provider)}, pasted just now` : 'Open a project to store it privately'}</Label>
        <div style={{ flexGrow: 1 }} />
        <Button variant="ghost" size="sm" testId="secret-keep" onClick={onKeep}>Keep as text</Button>
        <Button variant="primary" size="sm" kbd="↵" testId="secret-store" disabled={!workspace} onClick={onStore}>Store privately</Button>
      </div>
    </TrayFrame>
  )
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** The form: name the variable, pick the file, and see what storing does. */
export function SecretNameForm({ secretId, match, workspace, storeBlocked, speakStoreBlocked, onCancel, onStored, onStoreFailed, onStoringChange }: { secretId: number; match: SecretMatch; workspace: SecretWorkspace; storeBlocked?: string | null; speakStoreBlocked?: boolean; onCancel: () => void; onStored: (secretId: number, stored: StoredSecret) => void; onStoreFailed: (secretId: number, error: string) => boolean; onStoringChange: (secretId: number, storing: boolean, target?: { name: string; file: string }) => boolean }) {
  const t = useTheme()
  const [name, setName] = useState(match.name)
  const [file, setFile] = useState<string>(CATCH_FILES[0])
  const [checkState, setCheckState] = useState<{ key: string; check: SecretsTargetResult | { error: string } } | null>(null)
  const [busy, setBusy] = useState(false)
  const [storing, setStoring] = useState({ name: '', file: '' })
  const [error, setError] = useState('')
  const picked = useRef(false)
  const inFlight = useRef(false)
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const checked = useRef(false)
  const valid = NAME_RULE.test(name)
  const threadLive = useThreadLive(workspace.thread_id, workspace.machine_id), projectLive = useProjectLive(workspace.thread_id ? null : workspace.project_id, workspace.machine_id)
  const live = threadLive && projectLive

  // The first look picks the file: an existing git-ignored env file first, else `.env.local`. After the person chooses, it stays.
  useEffect(() => {
    let alive = true
    const firstWorkspace = workspace
    const client = workspaceClientOrNull(workspace)
    if (!client || !valid) return
    void (async () => {
      try {
        const results = await Promise.all(CATCH_FILES.map(async f => [f, await client.call('secrets.target', { ...workspaceParams(workspace), env_key: name, file: f }).catch(() => null)] as const))
        // A draft machine switch keeps this form and its edited name and
        // file. A late first look from the old machine must not move them.
        if (!alive || workspaceRef.current !== firstWorkspace) return
        if (!picked.current && !inFlight.current) {
          const best = results.find(([f, r]) => f === '.env' && r?.exists && r.ignored && !r.tracked) ?? results.find(([f, r]) => f === '.env.local' && r?.exists && r.ignored && !r.tracked)
          if (best) setFile(best[0])
        }
        picked.current = true
      } catch { /* the per-file check below reports */ }
    })()
    return () => { alive = false }
    // The file is chosen once, from the guessed name.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const client = workspaceClientOrNull(workspace)
    if (!client || !valid) { setCheckState(null); return }
    const key = secretCatchCheckKey(workspace, name, file)
    let alive = true
    // The first look is at once (the form opens already knowing what it will do); edits of the name wait for a pause.
    const delay = checked.current ? 200 : 0
    checked.current = true
    const timer = setTimeout(() => {
      client.call('secrets.target', { ...workspaceParams(workspace), env_key: name, file })
        .then(result => { if (alive) setCheckState({ key, check: result }) })
        .catch(e => { if (alive) setCheckState({ key, check: { error: problemLine(e, { action: 'check that file' }) } }) })
    }, delay)
    return () => { alive = false; clearTimeout(timer) }
  }, [name, file, valid, workspace.thread_id, workspace.project_id, workspace.machine_id, live])

  const check = checkState?.key === secretCatchCheckKey(workspace, name, file) ? checkState.check : null
  const result = check && !('error' in check) ? check : null
  const blocked = !!(check && 'error' in check) || !!result?.tracked
  const replaces = !!result?.replaces
  const addIgnore = !!result && !result.ignored && !result.tracked
  const store = async () => {
    if (inFlight.current || storeBlocked || !valid || blocked || !check) return
    // The parent pins this held secret by id before the daemon call starts.
    // If it is no longer the head, or another store owns the workspace, do not call.
    if (!onStoringChange(secretId, true, { name, file })) return
    inFlight.current = true
    picked.current = true
    setBusy(true); setStoring({ name, file }); setError('')
    try {
      // The person asked: a machine that is away says so ("SatyaMas is offline") instead of doing nothing.
      const client = workspaceClient(workspace)
      if (!client) throw new Error('Reconnect and try again.')
      const stored = await client.call('secrets.store', { ...workspaceParams(workspace), env_key: name, value: match.value, file, add_to_gitignore: addIgnore })
      onStored(secretId, { name: stored.env_key, file: stored.file, gitignoreUpdated: stored.gitignore_updated })
    } catch (e) {
      const line = problemSentence(e, { action: 'store the key' })
      // The parent claims the failure only while this composer is mounted.
      // Gone, it lands on a toast instead of this unmounted form.
      if (onStoreFailed(secretId, line)) setError(line)
    } finally {
      inFlight.current = false
      onStoringChange(secretId, false)
      setBusy(false)
    }
  }
  // Until the first look comes back the line stays empty rather than promising what Store does.
  const message = !valid || !check ? null
    : check && 'error' in check ? check.error
    : result?.tracked ? `Git tracks \`${file}\`, so it can't hold a key. Choose another file.`
    : replaces ? `\`${file}\` already has ${name}. Storing replaces it.`
    : addIgnore ? `Git doesn't ignore \`${file}\` yet; Koko adds it to \`.gitignore\`.`
    : `Saved to \`${file}\`, which Git ignores.`
  const failing = (check && 'error' in check) || result?.tracked
  const messageLine = storeBlocked && !busy ? storeBlocked : message?.replaceAll('`', '') ?? null
  // The wait line stays visible in every blocked form. Only the claiming
  // pane speaks it; the others stay silent rather than falling back to
  // their target-check line as though Store were available.
  const spokenMessage = storeBlocked && !busy ? (speakStoreBlocked ? storeBlocked : null) : messageLine
  const spoken = secretCatchSpoken({ error, busy, storingName: storing.name, storingFile: storing.file, invalidName: !valid, message: spokenMessage })
  return (
    <TrayFrame testId="secret-name">
      <div testId="secret-catch-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, paddingLeft: 6, paddingRight: 4, paddingTop: 6, paddingBottom: 4, gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 20 }}>
          <Icon source={G.key} size={14} color={t.textSecondary} />
          <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ flexShrink: 0 }}>Store the key privately</Label>
          <div style={{ flexGrow: 1 }} />
          <Label color={t.textTertiary} size={12} lineHeight={16} truncate>The agent gets the name, never the value</Label>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <TextField
            label="Variable name" testId="secret-name-input" mono autoFocus value={name} invalid={!valid} disabled={busy}
            onChange={value => { if (!inFlight.current) { setName(value.toUpperCase()); setError('') } }}
            leading={<Label color={t.textTertiary} size={12.5} font={FONT_MONO}>$</Label>}
            style={{ fontSize: 12.5 }} shell={{ flexGrow: 1, height: 28, borderRadius: 9 }}
            interceptKeys={['enter', 'escape']}
            onKeyDown={e => {
              if (e.key === 'escape') { e.preventDefault(); if (!inFlight.current) onCancel() }
              else if (e.key === 'enter' && !e.modifiers?.shift) { e.preventDefault(); void store() }
            }}
          />
          <PickerMenu testId="secret-file" side="top" align="end" disabled={busy} trigger={open => <PickerChip size="sm" open={open} disabled={busy} icon={G.file} motion="envFile" label={`Env file ${file}`}><Label color={t.text} size={12.5} lineHeight={16} weight={500} font={FONT_MONO}>{file}</Label></PickerChip>}>
            {CATCH_FILES.map(f => (
              <PickerItem key={f} id={f} testId={`secret-file-${f}`} onSelect={() => { if (!inFlight.current) { picked.current = true; setFile(f); setError('') } }}>
                <Label color={t.text} font={FONT_MONO} size={12.5}>{f}</Label>
              </PickerItem>
            ))}
          </PickerMenu>
        </div>
        {!valid && <Label color={t.red} size={12} lineHeight={17}>Use letters, digits and underscores, and start with a letter.</Label>}
        {error && <Label color={t.red} size={12} lineHeight={17}>{error}</Label>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 24 }}>
          <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            {messageLine && <Label color={failing ? t.red : t.textTertiary} size={12} lineHeight={17}>{messageLine}</Label>}
          </div>
          <Button variant="ghost" size="sm" kbd="esc" testId="secret-cancel" disabled={busy} onClick={() => { if (!inFlight.current) onCancel() }}>Cancel</Button>
          <Button variant="primary" size="sm" kbd="↵" testId="secret-confirm" busy={busy} busyLabel={null} disabled={!!storeBlocked || !valid || blocked || !check} onClick={() => void store()}>{replaces ? 'Replace' : 'Store'}</Button>
        </div>
      </div>
    </TrayFrame>
  )
}

export { toEnvName }
