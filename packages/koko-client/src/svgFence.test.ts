import { expect, test } from 'bun:test'
import { isSvgLanguage, renderSvgFence, SVG_SOURCE_LIMIT } from './svgFence.ts'

const draw = (source: string, dark = false, ink = '#111111') => renderSvgFence(source, dark, ink)
const picture = (source: string, dark = false, ink = '#111111') => {
  const result = draw(source, dark, ink)
  if (result.kind !== 'picture') throw new Error(`expected a picture, got ${result.reason}`)
  return result.picture
}
const wrap = (inner: string, attrs = 'viewBox="0 0 100 100"') => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`

test('svg tags qualify, case and trailing words aside', () => {
  for (const tag of ['svg', 'SVG', ' svg ', 'svg title="x"']) expect(isSvgLanguage(tag)).toBe(true)
  for (const tag of ['', undefined, 'mermaid', 'svgs', 'xml']) expect(isSvgLanguage(tag)).toBe(false)
})

test('a benign diagram renders with its size from the viewBox', () => {
  const pic = picture(wrap('<rect x="1" y="2" width="10" height="20" fill="#3366ff"/><text x="5" y="9">Hi &amp; bye</text>'))
  expect(pic.width).toBe(100)
  expect(pic.height).toBe(100)
  expect(pic.svg).toContain('<rect')
  expect(pic.svg).toContain('Hi &amp; bye')
  expect(pic.notes).toEqual([])
})

test('scripts, handlers, and javascript links never survive', () => {
  const pic = picture(wrap('<script>alert(1)</script><rect width="9" height="9" onload="alert(2)" onclick="x()"/><a href="javascript:alert(3)"><circle r="4"/></a>'))
  expect(pic.svg).not.toContain('script')
  expect(pic.svg).not.toContain('onload')
  expect(pic.svg).not.toContain('onclick')
  expect(pic.svg).not.toContain('javascript')
  expect(pic.svg).not.toContain('<a')
  expect(pic.svg).toContain('<circle')
})

test('external references are dropped: images, paints, use, styles', () => {
  const pic = picture(wrap('<image href="https://example.com/x.png" width="9" height="9"/><rect width="9" height="9" fill="url(http://evil.example/p)"/><use href="https://example.com/lib.svg#x"/><circle r="3" style="fill:url(file:///etc/passwd)"/>'))
  expect(pic.svg).not.toContain('example.com')
  expect(pic.svg).not.toContain('file:')
  expect(pic.notes).toContain('external images removed')
})

test('foreign content and animation are dropped and noted', () => {
  const pic = picture(wrap('<foreignObject width="9" height="9"><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject><rect width="9" height="9"><animate attributeName="x" values="0;9"/></rect>'))
  expect(pic.svg).not.toContain('foreignObject')
  expect(pic.svg).not.toContain('animate')
  expect(pic.notes).toContain('embedded content removed')
  expect(pic.notes).toContain('animation removed')
})

test('filters are dropped and noted; gradients and internal references keep drawing', () => {
  const pic = picture(wrap('<defs><filter id="b"><feGaussianBlur stdDeviation="2"/></filter><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs><rect width="9" height="9" fill="url(#g)" filter="url(#b)"/>'))
  expect(pic.svg).not.toContain('filter')
  expect(pic.svg).toContain('linearGradient')
  expect(pic.svg).toContain('url(#g)')
  expect(pic.notes).toContain('filters removed')
})

test('a raster data image draws; an svg data image does not', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const pic = picture(wrap(`<image href="${png}" width="9" height="9"/>`))
  expect(pic.svg).toContain('data:image/png')
  const nested = picture(wrap('<image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="9" height="9"/><rect width="4" height="4"/>'))
  expect(nested.svg).not.toContain('data:image/svg')
  expect(nested.notes).toContain('external images removed')
})

test('currentColor follows the theme ink', () => {
  const pic = picture(wrap('<path d="M0 0L9 9" stroke="currentColor"/>'), true, '#eeeeee')
  expect(pic.themeFollowing).toBe(true)
  expect(pic.svg).toContain('color="#eeeeee"')
  expect(pic.svg).toContain('stroke="currentColor"')
})

test('prefers-color-scheme rules pick the active side', () => {
  const source = wrap('<style>.box{fill:#ffffff}@media (prefers-color-scheme: dark){.box{fill:#000000}}</style><rect class="box" width="9" height="9"/>')
  expect(picture(source, false).svg).toContain('fill="#ffffff"')
  const dark = picture(source, true)
  expect(dark.svg).toContain('fill="#000000"')
  expect(dark.themeFollowing).toBe(true)
  expect(dark.svg).not.toContain('<style')
})

test('style elements cannot import or reach out', () => {
  const pic = picture(wrap('<style>@import url("https://example.com/x.css");.a{fill:url(https://example.com/p)}</style><rect class="a" width="9" height="9"/>'))
  expect(pic.svg).not.toContain('example.com')
  expect(pic.svg).not.toContain('@import')
})

test('oversized, empty, and malformed fences stay source', () => {
  expect(draw(wrap(`<rect width="9" height="9"/><!--${'x'.repeat(SVG_SOURCE_LIMIT)}-->`))).toEqual({ kind: 'source', reason: 'oversized' })
  expect(draw(wrap('<script>alert(1)</script>'))).toEqual({ kind: 'source', reason: 'empty' })
  expect(draw(wrap(''))).toEqual({ kind: 'source', reason: 'empty' })
  expect(draw('<svg><rect></svg>')).toEqual({ kind: 'source', reason: 'invalid' })
  expect(draw('not svg at all')).toEqual({ kind: 'source', reason: 'invalid' })
  expect(draw('<svg><rect width=9 height="9"/></svg>')).toEqual({ kind: 'source', reason: 'invalid' })
})

test('entity declarations and unknown entities are refused', () => {
  expect(draw('<!DOCTYPE svg [<!ENTITY x "boom">]><svg viewBox="0 0 9 9"><text>&x;</text></svg>')).toEqual({ kind: 'source', reason: 'invalid' })
  expect(draw(wrap('<text>&nosuch;</text>'))).toEqual({ kind: 'source', reason: 'invalid' })
  const pic = picture(wrap('<text>&#65;&#x42;</text>'))
  expect(pic.svg).toContain('AB')
})

test('sizes fall back to width and height, and huge canvases scale down', () => {
  const pic = picture('<svg width="200" height="50"><rect width="9" height="9"/></svg>')
  expect([pic.width, pic.height]).toEqual([200, 50])
  const huge = picture(wrap('<rect width="9" height="9"/>', 'viewBox="0 0 20000 10000"'))
  expect(huge.width).toBeLessThanOrEqual(4096)
  expect(huge.height).toBe(2048)
})

test('use of an internal shape draws; text escapes round-trip', () => {
  const pic = picture(wrap('<defs><path id="p" d="M0 0L1 1"/></defs><use href="#p"/><text>1 &lt; 2 &gt; 0</text>'))
  expect(pic.svg).toContain('<use')
  expect(pic.svg).toContain('href="#p"')
  expect(pic.svg).toContain('1 &lt; 2 &gt; 0')
})
