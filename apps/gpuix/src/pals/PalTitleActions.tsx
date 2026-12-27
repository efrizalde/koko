// Top-right title-bar controls for a Pal chat: a focused Pal actions menu and the Pal details sidebar toggle.
// Replaces the coding-thread Hand off, Fork/Worktree/Archive menu, and git EnvironmentTrigger controls.
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { toggleDock, useDock } from '../dock/store.ts'
import { openFind } from '../find/store.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'
import { shortcutLabel } from '../platform/keys.ts'
import { toast } from '../shell/toasts.tsx'
import { focusPane, getFocusedPaneId, usePaneAccess } from '../state.ts'
import {
  askDeletePal,
  openPalSettings,
  palLifecycle,
  setPalFlags,
  togglePalTechnicalSteps,
  usePalsUi,
} from './store.ts'
import { PalTransferItems } from './transfer/ComputerPals.tsx'

export function PalTitleActions({
  pal,
  threadId,
  paneId,
  size,
  inSplit,
}: {
  pal: Pal
  threadId: string
  paneId?: string
  size: number
  inSplit: boolean
}) {
  const pane = usePaneAccess()
  const findChord = useCommandChord('find-in-thread')
  const dock = useDock(threadId)
  const showTechnical = usePalsUi((s) => s.showTechnicalSteps)
  const iconSize = size === 28 ? 'md' : 'sm'
  const paused = pal.status === 'paused'

  return (
    <>
      <Menu
        align="end"
        minWidth={216}
        testId="pal-actions"
        trigger={(open) => (
          <IconButton
            icon={A.threadActions}
            motion="threadActions"
            label="Pal actions"
            glyph={16}
            size={iconSize}
            active={open}
            tabIndex={-1}
            style={{ pointerEvents: 'none' }}
          />
        )}
      >
        <MenuItem
          id="find"
          testId="pal-action-find"
          icon={N.find}
          motion="findInThread"
          label="Find in chat"
          shortcut={findChord ? chordCaps(findChord).join('') : undefined}
          onSelect={() => openFind(paneId ?? getFocusedPaneId() ?? 'main', threadId)}
        />
        <MenuItem
          id="technical-steps"
          testId="pal-action-technical-steps"
          icon={showTechnical ? N.check : N.events}
          label="Show technical steps"
          onSelect={togglePalTechnicalSteps}
        />
        <MenuSeparator />
        <MenuItem
          id="pause-resume"
          testId="pal-action-lifecycle"
          icon={paused ? N.arrowRight : N.stop}
          label={paused ? 'Resume' : 'Pause'}
          onSelect={() => void palLifecycle(pal, paused ? 'resume' : 'pause')}
        />
        <MenuItem
          id="restart"
          testId="pal-action-restart"
          icon={N.refresh}
          label="Restart session"
          onSelect={() =>
            void palLifecycle(pal, 'restart').then((next) => {
              if (next) toast(`Restarted ${next.profile.name}`)
            })
          }
        />
        <MenuItem
          id="pin"
          testId="pal-action-pin"
          icon={pal.pinned ? N.pinFilled : N.pin}
          motion="pin"
          label={pal.pinned ? 'Unpin' : 'Pin'}
          onSelect={() => void setPalFlags(pal, { pinned: !pal.pinned })}
        />
        <PalTransferItems pal={pal} />
        <MenuItem
          id="settings"
          testId="pal-action-settings"
          icon={N.settings}
          label="Pal settings…"
          onSelect={() => openPalSettings(pal.id)}
        />
        <MenuSeparator />
        <MenuItem
          id="delete"
          testId="pal-action-delete"
          icon={N.trash}
          label="Delete…"
          destructive
          onSelect={() => askDeletePal(pal.id)}
        />
      </Menu>
      {!inSplit && (
        <Tip label={shortcutLabel(`${dock.open ? 'Close' : 'Open'} Pal details (⌘J)`)} side="bottom">
          <div style={{ display: 'flex', flexShrink: 0, pointerEvents: 'auto' }}>
            <IconButton
              icon={N.panelRight}
              motion="toggleDock"
              label="Toggle Pal details"
              glyph={16}
              size={iconSize}
              active={dock.open}
              testId="dock-toggle"
              onClick={() => {
                focusPane(pane.id)
                toggleDock()
              }}
              style={{ pointerEvents: 'auto' }}
            />
          </div>
        </Tip>
      )}
    </>
  )
}
