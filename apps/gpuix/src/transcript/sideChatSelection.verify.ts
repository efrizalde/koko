import assert from 'node:assert/strict'
import { emptyThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { quoteFitsDraft, serializeQuote, type Quote } from '../composer/quotes.ts'
import { onComposerInsertQuote, onComposerSendRequest } from '../composer/store.ts'
import { chooseTab, closeTab, getDock, setDock } from '../dock/store.ts'
import { onWindowKeyDown } from '../nav/keys.ts'
import { setKeyPlatform } from '../platform/keys.ts'
import { createPane, focusPane, getFocusedPaneId, setPane } from '../state.ts'
import { registerHostedPane } from '../tabs/open.ts'
import { getMessageMenu, getQuoteSelection, menuSelection, messageMenuHandlers, noteQuoteMouseUp } from './quoteSelection.ts'
import { installSelectionKeys } from './selectionActions.ts'
import { attachSideSelection, beginSideSelection, cancelSideSelection, finishSelectedSideChat, getSideSelection, sidePaneId } from './sideChatSelection.ts'

const at = '2026-01-01T00:00:00Z'
const parent: Thread = {
  id: 'owner', title: 'Parser', project_id: 'repo', cwd: '/repo', provider: { kind: 'codex', instance: 'default' },
  status: 'idle', permission_mode: 'supervised', pinned: false, created_at: at, updated_at: at, last_seq: 9,
}
const fork: Thread = {
  ...parent, id: 'child', forked_from: { thread_id: parent.id, turn_id: 'old', title: parent.title, conversation: 'native', environment: 'local' },
}
const machineId = 'remote'
const host = 'split'
const pane = sidePaneId(host, parent.id, fork.id)
const source = { paneId: host, threadId: parent.id, seq: 8, role: 'user' as const }
const open = (thread: Thread) => ({ ...emptyThreadState(), loaded: true, thread })
createPane(host)
createPane(pane)
registerHostedPane(pane, host)
setPane(host, { selectedId: parent.id, machineId, open: open(parent) })
const selection = { ...source, text: 'selected', machineId, generation: 0, x: 0, y: 0 }
const begin = () => {
  assert.ok(beginSideSelection(selection))
  return getSideSelection()!
}
const dock = () => getDock(parent.id, machineId)
const received: Quote[] = []
let sends = 0
onComposerInsertQuote(`${host}:thread:${parent.id}`, () => assert.fail('reached the parent composer'))
onComposerInsertQuote(`main:thread:${fork.id}`, () => assert.fail('reached another pane showing the fork'))
onComposerSendRequest(`${pane}:thread:${fork.id}`, () => sends++)

assert.equal(beginSideSelection({ ...selection, text: '   ' }), false)
assert.equal(beginSideSelection({ ...selection, machineId: 'wrong' }), false)
assert.equal(beginSideSelection({ ...selection, generation: 1 }), false)
setKeyPlatform('win32')
installSelectionKeys()
const shortcut = () => onWindowKeyDown({ key: 'j', modifiers: { ctrl: true, shift: true } } as unknown as Parameters<typeof onWindowKeyDown>[0])
shortcut()
assert.equal(dock().open, false)
noteQuoteMouseUp({ getSelectedText: () => '  warm cache\nnext line  ' }, { button: 0 }, source)
shortcut()
assert.equal(getFocusedPaneId(), host)
assert.equal(getQuoteSelection(), null)
assert.equal(dock().tab, 'side')
assert.equal(dock().open, true)
assert.equal(getDock(parent.id, 'other').open, false)
const request = getSideSelection()!
assert.throws(() => finishSelectedSideChat(request, { ...fork, forked_from: undefined }))
assert.equal(getSideSelection(), request)
finishSelectedSideChat(request, fork)
const ready = getSideSelection()!
assert.equal(dock().tab, `side:${fork.id}`)
setPane(pane, { selectedId: fork.id, machineId, open: open(fork) })
assert.equal(attachSideSelection(ready, 'main'), false)
assert.equal(attachSideSelection(ready, pane), false)
onComposerInsertQuote(`${pane}:thread:${fork.id}`, quote => { received.push(quote); return true })
setPane(pane, { machineId, open: open({ ...fork, forked_from: undefined }) })
assert.equal(attachSideSelection(ready, pane), false)
setPane(pane, { open: open(fork) })
assert.equal(attachSideSelection(ready, pane), true)
assert.equal(attachSideSelection(ready, pane), false)
assert.equal(getSideSelection(), null)
assert.equal(received.length, 1)
const quote = received[0]!
assert.equal(quote.sourceSeq, source.seq)
assert.equal(quote.sourceThreadId, parent.id)
assert.equal(serializeQuote(quote), 'Quoting my own earlier message:\n> warm cache\n> next line')
assert.ok(quoteFitsDraft(quote, fork.id, machineId))
assert.ok(!quoteFitsDraft(quote, fork.id, 'other'))
assert.ok(!quoteFitsDraft(quote, parent.id, machineId))

for (const cancel of [
  () => { setDock(parent.id, { open: false }); setDock(parent.id, { open: true }) },
  () => { chooseTab(parent.id, 'agents'); chooseTab(parent.id, 'side') },
  () => { closeTab(parent.id, 'side'); chooseTab(parent.id, 'side') },
  () => { focusPane('main'); focusPane(host) },
  () => { setPane(host, { machineId: 'other' }); setPane(host, { machineId }) },
  () => cancelSideSelection(getSideSelection()!),
]) {
  const late = begin()
  cancel()
  finishSelectedSideChat(late, fork)
  assert.equal(getSideSelection(), null)
  assert.equal(dock().tab, 'side')
}
const superseded = begin()
const latest = begin()
finishSelectedSideChat(superseded, fork)
assert.equal(getSideSelection(), latest)
finishSelectedSideChat(latest, fork)
const loading = getSideSelection()!
chooseTab(parent.id, 'agents')
chooseTab(parent.id, `side:${fork.id}`)
assert.equal(attachSideSelection(loading, pane), false)
assert.equal(getSideSelection(), null)

finishSelectedSideChat(begin(), fork)
const wrongMachine = getSideSelection()!
setPane(pane, { machineId: 'other' })
setPane(pane, { machineId })
assert.equal(attachSideSelection(wrongMachine, pane), false)
assert.equal(getSideSelection(), null)

const menu = messageMenuHandlers({ getSelectedText: () => 'captured on remote' }, { ...source, role: 'assistant', sourceText: 'full text' })
menu.onMouseDown({ button: 2 })
setPane(host, { machineId: 'other' })
menu.onAuxClick({ button: 2 })
assert.equal(beginSideSelection(menuSelection(getMessageMenu()!)!), false)
assert.equal(getSideSelection(), null)
assert.equal(received.length, 1)
assert.equal(sends, 0)
