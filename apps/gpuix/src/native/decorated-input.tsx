import { useGpuixRequired, type PublicInstance, type TextareaProps } from '@gpuix/react'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useEditableFocusNote, useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { decoratedInputCapabilities, type InputDecoration } from './api.ts'
import { observeElementBounds } from './layout.ts'

/** Keeps the ordinary native editor/ref/undo model. Observes its own node, so several can share a testId (split panes). */
export function DecoratedTextarea({ decorations, ...props }: TextareaProps & { testId: string; value: string; decorations: InputDecoration[] }) {
  const editableFocus = useEditableFocusNote()
  const renderer = useGpuixRequired()
  const mounted = useRef<number | null>(null)
  const [node, setNode] = useState<PublicInstance | null>(null)
  const latest = useRef({ value: props.value, decorations })
  latest.current = { value: props.value, decorations }
  const lastApplied = useRef<string | null>(null)
  const needsRetry = useRef(false)
  const apply = (force = false) => {
    if (mounted.current == null) return
    const nextDecorations = latest.current.decorations
    const nextEncoded = nextDecorations.length === 0 ? '[]' : JSON.stringify(nextDecorations)
    if (!force && !needsRetry.current && lastApplied.current === nextEncoded) return
    try {
      decoratedInputCapabilities(renderer).setInputDecorations(mounted.current, nextDecorations, latest.current.value)
      needsRetry.current = false
      lastApplied.current = nextEncoded
    } catch (error) {
      needsRetry.current = true
      // Native typing can outrun React; composition owns the buffer until commit.
      // onChange/effect and key-up retry with the current value, without polling.
      if (!/Input changed before decorations|Input is secure or composing|Input is not mounted/.test(errorMessage(error))) throw error
    }
  }
  const currentApply = useRef(apply)
  currentApply.current = apply
  useEffect(() => {
    if (!node) return
    const stop = observeElementBounds(renderer, node.id, event => {
      mounted.current = event.rect ? event.elementId : null
      if (mounted.current != null) currentApply.current()
    })
    return () => { mounted.current = null; stop() }
  }, [renderer, node])
  const atomicCount = useRef(0)
  const encoded = decorations.length === 0 ? '[]' : JSON.stringify(decorations)
  useEffect(() => {
    const count = decorations.reduce((n, d) => d.atomic ? n + 1 : n, 0)
    const addedChip = count > atomicCount.current
    atomicCount.current = count
    if (encoded === '[]' && lastApplied.current === '[]' && !needsRetry.current) return
    apply(true)
    // A clipboard paste may finish uploading before the host commits the
    // replacement text. There may be no further key-up to retry the chip.
    if (addedChip) {
      const retry = setTimeout(() => { currentApply.current(true) }, 32)
      return () => clearTimeout(retry)
    }
  }, [renderer, props.value, encoded])
  // One stable callback: forwards to the caller's ref and records our own node.
  const outer = useRef<unknown>(null)
  outer.current = (props as { ref?: unknown }).ref
  const ownerRef = useKeyboardOwnerRef()
  const ref = useCallback((el: PublicInstance | null) => {
    ownerRef(el)
    setNode(el)
    const forward = outer.current
    if (typeof forward === 'function') forward(el)
    else if (forward && typeof forward === 'object') (forward as { current: unknown }).current = el
  }, [])
  return <textarea {...props} ref={ref} onFocus={event => { editableFocus.onFocus(); props.onFocus?.(event) }} onBlur={event => { editableFocus.onBlur(); props.onBlur?.(event) }} onKeyUp={event => { props.onKeyUp?.(event); if (needsRetry.current || latest.current.decorations.length > 0) apply(true) }} />
}
