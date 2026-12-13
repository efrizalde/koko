// The selection bar floats at the pointer where the selection ended and leaves
// with the selection. It never takes focus, so native selection and copy
// keep working under it; a bound chord shows as a hint after its label. In a
// narrow pane the hints drop first, then the labels (icon-only, the
// accessible name kept), before any action does.
//
// The right-click message menu lives here too: Copy takes the selection as
// captured on mouse-down, or the whole message source when nothing was
// selected, and the selection actions join it when there is a selection.
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { PopupLayer, popoverStyle } from '../composer/Menu.tsx'
import { chordCaps, useCommandChord, type Chord } from '../nav/keybindings.ts'
import { ContextMenu, MenuItem, Tip } from '../nav/overlay.tsx'
import { hostLeaf } from '../tabs/open.ts'
import { clearNativeSelection, writeClipboardText } from '../platform/os.ts'
import { useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'
import {
  clearQuoteSelection,
  closeMessageMenu,
  getQuoteSelection,
  menuSelection,
  useMessageMenu,
  useQuoteSelection,
  type QuoteSelection,
} from './quoteSelection.ts'
import { newChatFromSelection, quoteSelection, saveSelectionToNote, sideChatFromSelection } from './selectionActions.ts'

/** Below this pane width the chord hints leave; below the next, the labels do. */
const HINTS_MIN_WIDTH = 680
const LABELS_MIN_WIDTH = 420

function BarAction({ testId, icon, label, chord, showHint, showLabel, onClick }: {
  testId: string
  icon: string
  label: string
  chord: Chord | null
  showHint: boolean
  showLabel: boolean
  onClick: () => void
}) {
  return (
    <Tip disabled={showLabel} label={label} shortcut={chord ? chordCaps(chord) : undefined}>
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 2 }}>
        <Button variant="ghost" size="sm" testId={testId} icon={icon} label={label} onClick={onClick}>
          {showLabel ? label : undefined}
        </Button>
        {showHint && chord && <Kbd keys={chordCaps(chord)} />}
      </div>
    </Tip>
  )
}

export function QuoteToolbar({ paneId, threadId, paneWidth }: { paneId: string; threadId: ThreadId; paneWidth: number }) {
  const t = useTheme()
  const selection = useQuoteSelection(paneId, threadId)
  const citeChord = useCommandChord('cite-selection')
  const saveChord = useCommandChord('save-selection-to-note')
  const sideChord = useCommandChord('start-side-chat-from-selection')
  if (!selection) return null
  const showHint = paneWidth >= HINTS_MIN_WIDTH
  const showLabel = paneWidth >= LABELS_MIN_WIDTH
  return (
    <PopupLayer
      testId="quote-toolbar"
      position={{ x: selection.x, y: selection.y - 8 }}
      anchor="bottomCenter"
      fit="switch"
      onMouseDownOutside={(event: { button?: number; isRightClick?: boolean }) => {
        // Keep the source pane available until the right-press handler captures the native selection.
        if (event?.isRightClick || event?.button === 2) {
          queueMicrotask(() => { if (getQuoteSelection() === selection) clearQuoteSelection() })
        } else {
          clearQuoteSelection()
          clearNativeSelection()
        }
      }}
      style={{ ...popoverStyle(t), padding: 4 }}
    >
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 2 }}>
        <BarAction testId="quote-selection" icon={T.quote} label="Quote" chord={citeChord} showHint={showHint} showLabel={showLabel} onClick={() => quoteSelection(selection)} />
        <BarAction testId="save-selection" icon={T.note} label="Note" chord={saveChord} showHint={showHint} showLabel={showLabel} onClick={() => saveSelectionToNote(selection)} />
        <BarAction testId="new-chat-selection" icon={T.chatBubble} label="New chat" chord={null} showHint={showHint} showLabel={showLabel} onClick={() => newChatFromSelection(selection)} />
        {hostLeaf(paneId) === paneId && <BarAction testId="side-chat-selection" icon={T.fork} label="Start side chat" chord={sideChord} showHint={showHint} showLabel={showLabel} onClick={() => sideChatFromSelection(selection)} />}
      </div>
    </PopupLayer>
  )
}

/** The right-click menu on a settled message; streaming replies and images never open it. */
export function MessageMenu({ paneId, threadId }: { paneId: string; threadId: ThreadId }) {
  const menu = useMessageMenu(paneId, threadId)
  const citeChord = useCommandChord('cite-selection')
  const saveChord = useCommandChord('save-selection-to-note')
  const sideChord = useCommandChord('start-side-chat-from-selection')
  if (!menu) return null
  const selection = menuSelection(menu)
  const copy = () => {
    void writeClipboardText(menu.selection ?? menu.sourceText)
    closeMessageMenu()
    // Copying collapses the floating bar and the selection, so the next drag
    // selects adjacent text instead of hitting the bar.
    clearQuoteSelection()
    clearNativeSelection()
  }
  const act = (action: (selection: QuoteSelection) => void) => () => {
    closeMessageMenu()
    if (selection) action(selection)
  }
  return (
    <ContextMenu testId="message-menu" at={{ x: menu.x, y: menu.y }} onClose={closeMessageMenu} width={selection ? 264 : 208}>
      <MenuItem id="copy" testId="message-menu-copy" label={menu.selection ? 'Copy selection' : 'Copy message'} icon={T.copy} shortcut="⌘C" onSelect={copy} />
      {selection && (
        <>
          <MenuItem id="quote" testId="message-menu-quote" label="Quote" icon={T.quote} shortcut={citeChord ? chordCaps(citeChord).join('') : undefined} onSelect={act(quoteSelection)} />
          <MenuItem id="note" testId="message-menu-note" label="Save to note" icon={T.note} shortcut={saveChord ? chordCaps(saveChord).join('') : undefined} onSelect={act(saveSelectionToNote)} />
          <MenuItem id="new-chat" testId="message-menu-new-chat" label="New chat from selection" icon={T.chatBubble} onSelect={act(newChatFromSelection)} />
          {hostLeaf(paneId) === paneId && <MenuItem id="side-chat" testId="message-menu-side-chat" label="Start side chat" icon={T.fork} shortcut={sideChord ? chordCaps(sideChord).join('') : undefined} onSelect={act(sideChatFromSelection)} />}
        </>
      )}
    </ContextMenu>
  )
}
