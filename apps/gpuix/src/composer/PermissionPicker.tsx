// The permission-mode chip and its menu (`views/Composer.tsx:1248-1297`, the
// `.runtime-mode-menu` rules in `kit.css:3121`): 26rem wide, 6px body padding,
// 44px two-line rows 4px apart, an 18px icon 12px from the text, and the check
// on the selected mode. "Approve for me" reads in the accent when chosen; Full
// access is orange throughout, and so is its trigger.
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import type { PermissionMode, PickerRefusals, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { NO_REFUSALS, isRefusedMode, modeOffered } from '../../../../packages/koko-client/src/pickerRefusals.ts'
import { onlyFullAccess, permissionLockNote, permissionModeFor } from '../../../../packages/koko-client/src/permissionModes.ts'
import { G } from './glyphs.ts'
import { CheckMark, PickerItem, PickerMenu } from './Menu.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { usePaneCompact } from '../state.ts'
import { A } from '../motion/actionGlyphs.ts'

interface ModeInfo {
  mode: PermissionMode
  label: string
  description: string
  icon: string
}

export const MODES: ModeInfo[] = [
  { mode: 'supervised', label: 'Ask for approval', description: 'Always ask before editing files or running commands', icon: A.askApproval },
  { mode: 'accept-edits', label: 'Approve edits', description: 'Edit files freely, ask before running commands', icon: A.approveEdits },
  { mode: 'auto', label: 'Approve for me', description: 'Only ask for actions detected as potentially unsafe', icon: A.approveForMe },
  { mode: 'full-access', label: 'Full access', description: 'Unrestricted access to the internet and any file on your computer', icon: G.lockOpen },
]

/** The modes an agent offers, with Cursor's SDK wording (`Composer.tsx:899-906`). */
export function modesFor(kind: string | undefined, legacyCursor: boolean): ModeInfo[] {
  if (kind !== 'cursor' || legacyCursor) return MODES
  return MODES.filter((m) => m.mode === 'auto' || m.mode === 'full-access').map((m) =>
    m.mode === 'auto'
      ? { ...m, label: 'Auto-review', description: 'Run in Cursor’s sandbox with automatic review; no approval prompts' }
      : { ...m, description: 'Disable Cursor’s sandbox and automatic review' },
  )
}

export function PermissionPicker({
  mode: modeProp,
  trigger,
  labels,
  kind,
  status,
  legacyCursor = false,
  locked,
  allowReselect = false,
  refusals = NO_REFUSALS,
  onOpenChange,
  onChange,
}: {
  trigger?: (open: boolean) => React.ReactNode
  labels?: Record<PermissionMode, string>
  mode: PermissionMode
  kind: string | undefined
  status: ProviderStatus | undefined
  legacyCursor?: boolean
  locked?: boolean
  /** Allow picking the already-current mode (cancels a pending mid-turn mode change). */
  allowReselect?: boolean
  /** Modes this agent definitively refused (#337): hidden, or disabled while current. */
  refusals?: PickerRefusals
  onOpenChange?: (open: boolean) => void
  onChange: (mode: PermissionMode) => void
}) {
  const t = useTheme()
  let mode = modeProp
  // Antigravity on `-p` only runs in Full access: the menu lists that one mode, shown as chosen and not selectable, with the
  // reason below it. On ACP its status reports every mode and the menu is free.
  const fullAccessOnly = status ? onlyFullAccess(status) : kind === 'antigravity'
  const note = permissionLockNote(status ?? (kind as ProviderStatus['kind'] | undefined))
  const supported = (m: PermissionMode) =>
    legacyCursor || !status || !status.supported_permission_modes.length || status.supported_permission_modes.includes(m)
  // Modes the agent does not report are hidden, not dead rows: managed
  // requirements forbidding Full access leave no Full access row to pick.
  const modes = (fullAccessOnly ? MODES.filter((m) => m.mode === 'full-access') : modesFor(kind, legacyCursor)).filter(
    (m) => supported(m.mode) && modeOffered(refusals, m.mode, modeProp),
  )
  if (fullAccessOnly) mode = 'full-access'
  else if (!legacyCursor && status) mode = permissionModeFor(status, mode)
  const current = modes.find((m) => m.mode === mode)
  const effective = MODES.find((m) => m.mode === mode)!
  const info = current ?? { ...effective, label: 'Choose permissions', description: `${effective.label} is not supported by the selected agent` }
  const accent = mode === 'full-access' ? t.fullAccess : mode === 'auto' ? t.link : undefined
  // `@max-[480px]:sr-only` (and always in a split pane): the label leaves, the icon chip stays.
  const fit = useFooterFit()
  const compact = usePaneCompact()
  const showLabel = !!trigger || (fit.labels && !compact)

  return (
    <PickerMenu
      testId={trigger ? "schedule-permission" : "mode-picker"}
      label="Permission mode"
      side="top"
      align="start"
      width={416}
      padding={6}
      gap={4}
      disabled={locked}
      onOpenChange={onOpenChange}
      rootStyle={trigger ? { flexDirection: 'column' } : undefined}
      trigger={trigger && current && mode === modeProp ? trigger : (open) => (
        <PickerChip
          bare
          truncate
          motion="permissionPicker"
          open={open}
          chevron={showLabel}
          label={info.label}
          lead={<Icon source={info.icon} size={16} color={accent ?? t.iconSecondary} />}
        >
          {showLabel ? <Label color={accent ?? t.text} size={13} lineHeight={18} weight={500} truncate>{!trigger && info.mode === 'supervised' && current ? 'Ask' : info.label}</Label> : null}
        </PickerChip>
      )}
    >
      {modes.map((m) => {
        const checked = m.mode === mode
        const refused = isRefusedMode(refusals, m.mode)
        const tone = m.mode === 'full-access' ? t.fullAccess : m.mode === 'auto' && checked ? t.link : null
        return (
          <PickerItem
            key={m.mode}
            id={m.mode}
            testId={`mode-${m.mode}`}
            disabled={!supported(m.mode) || refused}
            onSelect={() => {
              if (!checked || allowReselect) onChange(m.mode)
            }}
            style={{ minHeight: 44, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, minWidth: 0 }}>
              <Icon source={m.icon} size={18} color={tone ?? t.text} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexShrink: 1 }}>
                <Label color={tone ?? t.text} weight={500} lineHeight={17.5}>
                  {labels?.[m.mode] ?? m.label}
                </Label>
                <Label color={tone ?? t.textSecondary} size={12} lineHeight={16.5}>
                  {refused ? 'Not available for this agent' : m.description}
                </Label>
              </div>
            </div>
            <CheckMark color={tone ?? t.text} visible={checked} />
          </PickerItem>
        )
      })}
      {fullAccessOnly && note ? (
        <div data-koko-id="mode-lock-note" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 4 }}>
          <Label color={t.textSecondary} size={12} lineHeight={16.5}>
            {note}
          </Label>
        </div>
      ) : null}
    </PickerMenu>
  )
}
