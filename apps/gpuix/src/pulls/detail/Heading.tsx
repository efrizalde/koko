// The Summary heading: repo badge · #n · state pill on one line, the title, then who wants to merge what into where. The project and
// the branch pair are not repeated (the list header already names the project).
import { useEffect, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { Icon } from '../../icons.tsx'
import { IconButton } from '../../kit/IconButton.tsx'
import { TextField } from '../../kit/Field.tsx'
import { N } from '../../nav/glyphs.ts'
import { Avatar } from '../../kit/Avatar.tsx'
import { SwapOnChange } from '../../motion/kit.tsx'
import { popTransform, useCountPop } from '../../kit/Pop.tsx'
import type { PrDetailResult } from '../../../../../packages/koko-client/src/types.ts'
import { FONT_MONO } from '../../theme.ts'
import { alpha } from '../../transcript/kit.tsx'
import { Label, ink, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { agoPhrase } from '@/views/pullRequests/prFormat'
import { RepoBadge } from '../list/parts.tsx'
import { isGitLabMergeRequest } from "../../../../../packages/koko-client/src/pullRequests.ts"
import { actionFailure, canRenameTitle, checkTitle, titleLimit, wantsToMerge } from './model.ts'
import { A } from '../../motion/actionGlyphs.ts'

/** The state pill. When the state changes after the pull request opened (a merge), the label swaps and the pill pops (`t-pop`, once). */
export function StatePill({ pr }: { pr: PrDetailResult['pull_request'] }) {
  const t = useTheme()
  const open = pr.state === 'OPEN' && !pr.is_draft
  const label = pr.is_draft ? 'Draft' : pr.state === 'OPEN' ? 'Open' : pr.state === 'MERGED' ? 'Merged' : 'Closed'
  const pops = useCountPop(label)
  const pop = pops ? popTransform() : undefined
  const paint = pop ? { ...pop, generation: pops } : { initial: false as const, animate: { scale: 1, opacity: 1 }, transition: { duration: 0 }, generation: 0 }
  const color = open ? t.green : pr.state === 'MERGED' ? t.prMerged : t.textSecondary
  return <div testId="pr-state-pill" paintTransform={paint} style={{ ...row, gap: 4, height: 20, borderRadius: 6, paddingLeft: 5, paddingRight: 7, backgroundColor: open ? alpha(t.green, 0.12) : pr.state === 'MERGED' ? alpha(t.prMerged, 0.12) : ink(t, 0.07) }}><Icon source={N.pullRequest} size={13} color={color} /><SwapOnChange active={label} style={{ justifyContent: 'flex-start' }}><Label color={color} size={12} lineHeight={16} weight={500}>{label}</Label></SwapOnChange></div>
}

function Branch({ name }: { name: string }) {
  const t = useTheme()
  return <div style={{ ...row, height: 20, paddingLeft: 6, paddingRight: 6, borderRadius: 5, backgroundColor: ink(t, t.variant === 'dark' ? 0.06 : 0.05), flexShrink: 1 }}><Label color={t.text} size={12} lineHeight={16} font={FONT_MONO} truncate>{name}</Label></div>
}

/**
 * The title, with a pencil beside it when this account may rename. The field
 * takes the title's place at the same height, so the diff stat and checks
 * around it do not move: Enter or blur saves, Escape cancels, an empty or
 * over-limit title is refused with the field kept open, and focus returns to
 * the pencil after an Enter save or a cancel (a blur save leaves focus where
 * the user put it). The parent shows the new title at once and rolls back
 * with `renameError` if the host refuses.
 */
function Title({ detail, compact, onRename, renameError }: { detail: PrDetailResult; compact: boolean; onRename?: (title: string) => Promise<boolean>; renameError?: string | null }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const p = detail.pull_request
  const gitlab = isGitLabMergeRequest(p.url)
  const noun = gitlab ? 'merge request' : 'pull request'
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(p.title)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const editingRef = useRef(false)
  const returnFocus = useRef(false)
  const pencil = useRef<PublicInstance | null>(null)
  const size = compact ? 20 : 22
  const lineHeight = compact ? 26 : 28
  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false
      if (pencil.current) renderer?.focusElement?.(pencil.current.id)
    }
  }, [editing, renderer])
  const close = (focusPencil: boolean) => {
    editingRef.current = false
    returnFocus.current = focusPencil
    setFieldError(null)
    setEditing(false)
  }
  const begin = () => {
    setDraft(p.title)
    setFieldError(null)
    setDismissedError(renameError ?? null)
    editingRef.current = true
    setEditing(true)
  }
  const cancel = () => { if (editingRef.current) close(true) }
  const save = (fromBlur: boolean) => {
    if (!editingRef.current) return
    const checked = checkTitle(draft, titleLimit(p.url), noun)
    if (!checked.ok) { setFieldError(checked.error); return }
    close(!fromBlur)
    if (checked.title !== p.title) void onRename?.(checked.title)
  }
  const shownError = editing ? fieldError : renameError && renameError !== dismissedError ? actionFailure(renameError) : null
  return (
    <div style={{ ...column, gap: 4 }}>
      <div style={{ ...row, alignItems: 'flex-start', gap: 6, minHeight: lineHeight }}>
        {editing ? (
          <TextField
            autoFocus
            label={`${gitlab ? 'Merge request' : 'Pull request'} title`}
            testId="pr-title-input"
            value={draft}
            invalid={!!fieldError}
            onChange={value => { setDraft(value); setFieldError(null) }}
            onSubmit={() => save(false)}
            onBlur={() => save(true)}
            onKeyDown={e => { if (e.key === 'escape') cancel() }}
            style={{ fontSize: size, fontWeight: 600 }}
            shell={{ flexGrow: 1, minWidth: 0, height: lineHeight }}
          />
        ) : (
          <>
            <Label color={t.text} size={size} lineHeight={lineHeight} weight={600} style={{ flexGrow: 1, minWidth: 0 }}>{p.title}</Label>
            {onRename && canRenameTitle(detail) && (
              <div style={{ paddingTop: 2 }}>
                <IconButton ref={pencil} icon={A.renameTitle} motion="renameTitle" label={`Rename ${noun} title`} testId="pr-title-rename" size="sm" onClick={begin} />
              </div>
            )}
          </>
        )}
      </div>
      {shownError && <div testId="pr-title-error"><Label color={t.red} size={12.5} lineHeight={18}>{shownError}</Label></div>}
    </div>
  )
}

export function Heading({ detail, projectId, repo, repoName, compact, onRename, renameError }: { detail: PrDetailResult; projectId: string; /** A group member's path. */ repo?: string; repoName: string; compact: boolean; onRename?: (title: string) => Promise<boolean>; renameError?: string | null }) {
  const t = useTheme()
  const p = detail.pull_request
  return (
    <div testId="pr-heading" style={{ ...column, gap: 10 }}>
      <div style={{ ...row, gap: 8 }}>
        <RepoBadge testId="pr-repo" name={repoName} projectId={projectId} {...(repo ? { repo } : {})} maxWidth={240} />
        <Label color={t.textSecondary} size={12.5} lineHeight={18}>{`${isGitLabMergeRequest(p.url) ? 'Merge request !' : '#'}${p.number}`}</Label>
        <Label color={t.textTertiary} size={12.5} lineHeight={18}>·</Label>
        <StatePill pr={p} />
      </div>
      <Title detail={detail} compact={compact} onRename={onRename} renameError={renameError} />
      <div style={{ ...row, flexWrap: 'wrap', gap: 6, rowGap: 4 }}>
        <Avatar login={p.author} url={p.author_avatar_url} size={compact ? 18 : 20} />
        <Label color={t.text} size={13} lineHeight={20} weight={500}>{p.author}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={20}>{wantsToMerge(p.state, detail.timeline_counts?.commits)}</Label>
        <Branch name={p.base} />
        <Label color={t.textSecondary} size={13} lineHeight={20}>from</Label>
        <Branch name={p.head} />
        <Label color={t.textSecondary} size={13} lineHeight={20}>{`· ${agoPhrase(p.created_at ?? p.updated_at)}`}</Label>
      </div>
    </div>
  )
}
