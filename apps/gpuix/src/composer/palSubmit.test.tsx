import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { ComposerSubmit } = await import('../Composer.tsx')
const { ThemeProvider } = await import('../ui.tsx')

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

function harness() {
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>()
  let rootId = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}) }
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { detach(id); gone.push(id) }
        else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
    focusElement() {},
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  return {
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    findAll: (pred: (props: Record<string, any>) => boolean) => walk(rootId).filter(id => pred(custom.get(id) ?? {})),
    propsOf: (id: number) => custom.get(id) ?? {},
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

function makeActions() {
  const calls: string[] = []
  const actionsRef = {
    current: {
      addFiles: () => {},
      addClipboardImage: () => {},
      copyPromptLink: () => {},
      stash: () => {},
      toggleStash: () => {},
      sendClipboard: () => {},
      pullClipboard: () => {},
      openAttach: () => {},
      openMode: () => {},
      changeDelivery: () => {},
      submit: (override?: 'steer' | 'queue') => { calls.push(`submit:${override ?? 'default'}`) },
      stop: () => { calls.push('stop') },
      pickMode: () => {},
      pickInteraction: () => {},
      pickModel: () => {},
      pickMachine: () => {},
      pickAccount: () => {},
      toggleCompare: () => {},
      clearCompare: () => {},
      openManageAccounts: () => {},
      openBrowseCatalog: () => {},
      reloadModels: () => {},
      registerModelPicker: () => {},
      openChange: () => {},
      dismissRefusal: () => {},
      setEffort: () => {},
      setServiceTier: () => {},
    },
  }
  return { calls, actionsRef: actionsRef as any }
}

test('Pal composer keeps one button that swaps from Stop to Send in place while typing', () => {
  const h = harness()
  const { calls, actionsRef } = makeActions()
  const render = (over: Partial<{ running: boolean; starting: boolean; sending: boolean; stopping: boolean; canSend: boolean; chatOnly: boolean; canSteer: boolean }> = {}) => {
    h.render(
      <ThemeProvider>
        <ComposerSubmit
          chatOnly={over.chatOnly ?? true}
          running={over.running ?? true}
          starting={over.starting ?? false}
          sending={over.sending ?? false}
          stopping={over.stopping ?? false}
          canSend={over.canSend ?? false}
          canSteer={over.canSteer}
          steering={false}
          deliveryMode="queue"
          disabledReason={over.canSend ? null : 'Write a message or attach a file.'}
          hasStop
          showLabel
          actionsRef={actionsRef}
        />
      </ThemeProvider>,
    )
  }

  // Working with an empty draft: one Stop button.
  render({ running: true, canSend: false })
  const stopIds = h.findAll(p => p.testId === 'stop' || p.testId === 'send')
  expect(stopIds.length).toBe(1)
  const buttonId = stopIds[0]!
  expect(h.propsOf(buttonId).testId).toBe('stop')
  h.fire(buttonId, { eventType: 'click' })
  expect(calls).toEqual(['stop'])

  // Typing while working: same button element swaps to Send (no second button).
  render({ running: true, canSend: true })
  const sendIds = h.findAll(p => p.testId === 'stop' || p.testId === 'send')
  expect(sendIds).toEqual([buttonId])
  expect(h.propsOf(buttonId).testId).toBe('send')
  h.fire(buttonId, { eventType: 'click' })
  expect(calls).toEqual(['stop', 'submit:queue'])

  // In-flight send after draft clears stays in sending mode rather than flashing Stop.
  render({ running: true, canSend: false, sending: true })
  expect(h.findAll(p => p.testId === 'stop' || p.testId === 'send')).toEqual([buttonId])
  expect(h.propsOf(buttonId).testId).toBe('send')

  // Once the send completes and draft is empty, the same button swaps back to Stop.
  render({ running: true, canSend: false, sending: false })
  expect(h.findAll(p => p.testId === 'stop' || p.testId === 'send')).toEqual([buttonId])
  expect(h.propsOf(buttonId).testId).toBe('stop')

  // A pending stop stays disabled Stopping… even when a draft is typed.
  render({ running: true, canSend: true, stopping: true })
  expect(h.findAll(p => p.testId === 'stop' || p.testId === 'send')).toEqual([buttonId])
  expect(h.propsOf(buttonId).testId).toBe('stop')
  expect(h.propsOf(buttonId)['aria-label']).toBe('Stopping…')
  h.fire(buttonId, { eventType: 'click' })
  expect(calls).toEqual(['stop', 'submit:queue'])
})

test('regular thread composer still keeps RunningControls alongside Stop while typing', () => {
  const h = harness()
  const { actionsRef } = makeActions()
  h.render(
    <ThemeProvider>
      <ComposerSubmit
        chatOnly={false}
        running
        starting={false}
        sending={false}
        stopping={false}
        canSend
        canSteer
        steering={false}
        deliveryMode="queue"
        disabledReason={null}
        hasStop
        showLabel
        actionsRef={actionsRef}
      />
    </ThemeProvider>,
  )
  expect(h.findAll(p => p.testId === 'delivery-pill').length).toBe(1)
  expect(h.findAll(p => p.testId === 'stop').length).toBe(1)
  expect(h.findAll(p => p.testId === 'send').length).toBe(0)
})
