import { describe, expect, test } from 'bun:test'
import { galleryEligible, galleryEstimate, groupImageRuns, imageRunLength, stepViewable } from './imageGallery.ts'
import { markdownParts } from './markdown.tsx'

const isImagePart = (part: { kind: string; text: string }) => part.kind === 'image' && galleryEligible(part.text)

describe('gallery grouping (#173)', () => {
  test('two or more consecutive reply images form one gallery; a lone image stays single', () => {
    const parts = markdownParts('Here:\n\n![One](a.png)\n\n![Two](b.png)\n\n![Three](c.png)\n\nDone.')
    const runs = groupImageRuns(parts, isImagePart)
    expect(runs.map(run => run.kind)).toEqual(['other', 'gallery', 'other'])
    const gallery = runs[1]!
    expect(gallery.kind === 'gallery' && gallery.items.map(part => part.text)).toEqual(['a.png', 'b.png', 'c.png'])
  })

  test('mixed text and code break groups', () => {
    const parts = markdownParts('![One](a.png)\n\nBetween.\n\n![Two](b.png)\n\n![Three](c.png)\n\n```\ncode\n```\n\n![Four](d.png)')
    const runs = groupImageRuns(parts, isImagePart)
    expect(runs.map(run => run.kind)).toEqual(['single', 'other', 'gallery', 'other', 'single'])
  })

  test('a video reference keeps its own card and breaks a run', () => {
    const parts = markdownParts('![One](a.png)\n\n![Demo](demo.mp4)\n\n![Two](b.png)')
    expect(parts.map(part => part.kind)).toEqual(['image', 'image', 'image'])
    const runs = groupImageRuns(parts, isImagePart)
    expect(runs.map(run => run.kind)).toEqual(['single', 'other', 'single'])
    expect(galleryEligible('demo.mp4')).toBe(false)
    expect(galleryEligible('shot.png')).toBe(true)
  })

  test('images on one line group the same way', () => {
    const parts = markdownParts('![One](a.png) ![Two](b.png)')
    expect(groupImageRuns(parts, isImagePart).map(run => run.kind)).toEqual(['gallery'])
  })

  test('run length counts only from an image', () => {
    const items = ['img', 'img', 'text', 'img']
    const isImage = (item: string) => item === 'img'
    expect(imageRunLength(items, 0, isImage)).toBe(2)
    expect(imageRunLength(items, 2, isImage)).toBe(0)
    expect(imageRunLength(items, 3, isImage)).toBe(1)
  })

  test('estimates: singles keep 234 each, a strip is tile rows plus its margins', () => {
    expect(galleryEstimate(0)).toBe(0)
    expect(galleryEstimate(1)).toBe(234)
    expect(galleryEstimate(2)).toBe(126 + 24)
    expect(galleryEstimate(4)).toBe(126 + 24)
    expect(galleryEstimate(5)).toBe(2 * 126 + 8 + 24)
    expect(galleryEstimate(9)).toBe(3 * 126 + 2 * 8 + 24)
    // A strip is always shorter than the stacked blocks it replaces.
    for (const count of [2, 3, 5, 9, 20]) expect(galleryEstimate(count)).toBeLessThan(count * 234)
  })

  test('viewer stepping skips tiles that cannot be shown and clamps at the ends', () => {
    const viewable = [0, 2, 3] // tile 1 failed or is still loading
    expect(stepViewable(viewable, 0, 1)).toBe(2)
    expect(stepViewable(viewable, 2, 1)).toBe(3)
    expect(stepViewable(viewable, 3, 1)).toBe(3)
    expect(stepViewable(viewable, 3, -1)).toBe(2)
    expect(stepViewable(viewable, 0, -1)).toBe(0)
    expect(stepViewable(viewable, 1, 1)).toBe(1)
    expect(stepViewable([], 0, 1)).toBe(0)
  })
})
