import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ReactNode } from 'react'
import { clockDuration, Label } from './ui.tsx'
import { Para } from './transcript/kit.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

function render(node: ReactNode) {
  const styles = new Map<number, Record<string, unknown>>()
  const types = new Map<number, string>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a] of JSON.parse(json) as [string, number, any][]) {
        if (op === 'createElement') types.set(id, a)
        else if (op === 'setStyle') styles.set(id, a ?? {})
      }
      return []
    },
    getWindowSize: () => ({ width: 800, height: 600 }),
    focusElement() {},
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
  }
  const root = createRoot(renderer)
  try {
    flushSync(() => root.render(node))
    // Each label is a styled text element wrapping a bare text node.
    return [...types.entries()]
      .filter(([, type]) => type === 'text')
      .map(([id]) => styles.get(id) ?? {})
      .filter((style) => style.fontSize != null)
  } finally {
    flushSync(() => root.render(null))
  }
}

test('a truncated right-to-left label keeps its opening words', () => {
  const [arabic, hebrew, latin, mixed, untruncated] = render(
    <div>
      <Label color="#000" truncate>تقرير الربع الأول النهائي.pdf</Label>
      <Label color="#000" truncate>דוח רבעוני סופי.pdf</Label>
      <Label color="#000" truncate>Quarterly report final.pdf</Label>
      <Label color="#000" truncate>report تقرير.pdf</Label>
      <Label color="#000">تقرير الربع الأول النهائي.pdf</Label>
    </div>,
  )
  // The cut takes the visual start, which is the logical end of the name,
  // and the name aligns to its own start inside its box.
  expect(arabic).toMatchObject({ textAlign: 'right', textOverflow: 'ellipsis-start', whiteSpace: 'nowrap' })
  expect(hebrew).toMatchObject({ textAlign: 'right', textOverflow: 'ellipsis-start' })
  // Latin and Latin-led mixed names truncate exactly as before.
  expect(latin).toMatchObject({ textOverflow: 'ellipsis' })
  expect(latin?.textAlign).toBeUndefined()
  expect(mixed).toMatchObject({ textOverflow: 'ellipsis' })
  expect(mixed?.textAlign).toBeUndefined()
  // A row that is not truncated looks unchanged.
  expect(untruncated?.textAlign).toBeUndefined()
  expect(untruncated?.textOverflow).toBeUndefined()
})

test('a line-clamped right-to-left title aligns to its own start', () => {
  const [clamped, centered] = render(
    <div>
      <Label color="#000" style={{ lineClamp: 2, textOverflow: 'ellipsis' }}>إصلاح مشكلة truncation في العناوين الطويلة جدًا</Label>
      <Label color="#000" truncate style={{ textAlign: 'center' }}>تقرير.pdf</Label>
    </div>,
  )
  expect(clamped).toMatchObject({ textAlign: 'right', lineClamp: 2 })
  // A caller's alignment wins; the ellipsis still falls at the logical end.
  expect(centered).toMatchObject({ textAlign: 'center', textOverflow: 'ellipsis-start' })
})

test('unclamped prose follows most of its words, caller alignment wins', () => {
  const [arabic, hebrew, latin, centered] = render(
    <div>
      <Para color="#000">React هو مكتبة لبناء واجهات المستخدم التفاعلية</Para>
      <Para color="#000">האם כדאי להשתמש ב React כאן</Para>
      <Para color="#000">The word مرحبا means hello in Arabic</Para>
      <Para color="#000" style={{ textAlign: 'center' }}>مرحبا بالعالم</Para>
    </div>,
  )
  expect(arabic).toMatchObject({ textAlign: 'right' })
  expect(hebrew).toMatchObject({ textAlign: 'right' })
  expect(latin?.textAlign).toBeUndefined()
  expect(centered).toMatchObject({ textAlign: 'center' })
})

test('an unreadable clock duration reads as absent, never NaNh NaNm', () => {
  expect(clockDuration(0)).toBe('0s')
  expect(clockDuration(83_000)).toBe('1m 23s')
  expect(clockDuration(3_723_000)).toBe('1h 2m')
  expect(clockDuration(Number.NaN)).toBe('')
  expect(clockDuration(Number.POSITIVE_INFINITY)).toBe('')
  expect(clockDuration(Number.NEGATIVE_INFINITY)).toBe('')
})
