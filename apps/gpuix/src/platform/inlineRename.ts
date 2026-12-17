// An inline rename field that stays open until its save settles: submitting
// keeps the typed name in place while saving and after a failure, so the user
// can correct or retry without retyping. Success (or an empty/unchanged name)
// closes it; Escape cancels at any point, including mid-save, and a second
// submit while one is in flight never double-saves. Beginning a rename that
// is already open (a double-click, F2, a menu again) keeps the in-progress
// text instead of resetting it.
import { useEffect, useRef, useSyncExternalStore } from 'react'

export interface InlineRenameState {
  open: boolean
  /** The field's text, exactly as typed; a failure leaves it untouched. */
  draft: string
  saving: boolean
  /** The last save's failure, or null. The caller words it (a toast). */
  error: unknown
}

export interface InlineRenameOptions {
  /** The name shown when the field is closed, read when a rename begins. */
  current: () => string
  save: (next: string) => Promise<unknown>
  /** The name to save for a draft, or null to close without saving. */
  normalize?: (draft: string, original: string) => string | null
  /** Every failure, including one that lands after Escape closed the field. */
  onFailure?: (error: unknown) => void
  /** The field opened or closed, for a caller that owns the open flag. */
  onOpenChange?: (open: boolean) => void
}

const trimmed = (draft: string, original: string): string | null => {
  const next = draft.trim()
  return next && next !== original ? next : null
}

export class InlineRename {
  private options: InlineRenameOptions
  private original = ''
  private failedDraft: string | null = null
  private attempt = 0
  private listeners = new Set<() => void>()
  state: InlineRenameState = { open: false, draft: '', saving: false, error: null }

  constructor(options: InlineRenameOptions) {
    this.options = options
  }

  /** Fresh closures from the latest render; the session itself carries over. */
  update(options: InlineRenameOptions) {
    this.options = options
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<InlineRenameState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private close() {
    this.attempt += 1
    this.failedDraft = null
    this.set({ open: false, draft: this.options.current(), saving: false, error: null })
    this.options.onOpenChange?.(false)
  }

  /** Open the field on the current name. Already open: keep the typed text. */
  begin = () => {
    if (this.state.open) return
    this.original = this.options.current()
    this.failedDraft = null
    this.set({ open: true, draft: this.original, saving: false, error: null })
    this.options.onOpenChange?.(true)
  }

  /** Follow an externally owned open flag (the project row's rename store). */
  syncOpen = (open: boolean) => {
    if (open) this.begin()
    else if (this.state.open) this.close()
  }

  change = (draft: string) => {
    if (!this.state.open || this.state.saving) return
    this.set({ draft })
  }

  /** Escape: close without saving, even while a save is in flight. */
  cancel = () => {
    if (this.state.open) this.close()
  }

  /** The row now shows a different thing: drop the session silently. */
  reset = () => {
    if (this.state.open) this.close()
    else this.attempt += 1
  }

  submit = async (source?: 'blur'): Promise<void> => {
    if (!this.state.open || this.state.saving) return
    // Clicking away from an unchanged failed name leaves it instead of
    // retrying (and re-reporting) the same failure; Enter still retries it,
    // and a corrected name still saves on blur.
    if (source === 'blur' && this.state.error && this.state.draft === this.failedDraft) {
      this.close()
      return
    }
    const next = (this.options.normalize ?? trimmed)(this.state.draft, this.original)
    if (next === null) {
      this.close()
      return
    }
    const attempt = ++this.attempt
    this.set({ saving: true, error: null })
    try {
      await this.options.save(next)
      if (attempt === this.attempt && this.state.open) this.close()
    } catch (error) {
      this.options.onFailure?.(error)
      // Cancelled (or replaced) while saving: the field is already closed and
      // the failure above is the only word. Otherwise stay open on the typed
      // name so it can be corrected and retried in place.
      if (attempt === this.attempt && this.state.open) {
        this.failedDraft = this.state.draft
        this.set({ saving: false, error })
      }
    }
  }
}

export interface UseInlineRenameOptions extends InlineRenameOptions {
  /** Externally owned open flag; omit for a field the hook opens itself. */
  open?: boolean
  /** Whose name this is; changing it drops any session in progress. */
  identity?: string
}

export function useInlineRename({ open, identity, ...options }: UseInlineRenameOptions) {
  const ref = useRef<InlineRename | null>(null)
  if (ref.current === null) ref.current = new InlineRename(options)
  const rename = ref.current
  rename.update(options)
  const state = useSyncExternalStore(rename.subscribe, () => rename.state)
  const seenIdentity = useRef(identity)
  useEffect(() => {
    if (seenIdentity.current !== identity) {
      seenIdentity.current = identity
      rename.reset()
    }
  }, [identity, rename])
  useEffect(() => {
    if (open !== undefined) rename.syncOpen(open)
  }, [open, rename])
  return { ...state, begin: rename.begin, change: rename.change, submit: rename.submit, cancel: rename.cancel }
}
