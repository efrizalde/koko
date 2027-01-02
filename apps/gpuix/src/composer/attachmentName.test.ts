import { describe, expect, test } from 'bun:test'
import { fitAttachmentName, splitAttachmentName } from './attachmentName.ts'

describe('splitAttachmentName', () => {
  test('a short trailing extension splits off whole', () => {
    expect(splitAttachmentName('quarterly-report-final.pdf')).toEqual({ stem: 'quarterly-report-final', extension: '.pdf' })
    expect(splitAttachmentName('archive.tar.gz')).toEqual({ stem: 'archive.tar', extension: '.gz' })
    expect(splitAttachmentName('photo.JPEG')).toEqual({ stem: 'photo', extension: '.JPEG' })
  })

  test('names without a short extension stay whole', () => {
    for (const name of ['README', '.gitignore', 'notes.', 'report.verylongextension', 'two words.txt ', 'a.b/c', 'folder.name/file']) {
      expect(splitAttachmentName(name)).toEqual({ stem: name, extension: '' })
    }
  })

  test('a path keeps its folders in the stem', () => {
    expect(splitAttachmentName('docs.v1/report.pdf')).toEqual({ stem: 'docs.v1/report', extension: '.pdf' })
    expect(splitAttachmentName('docs\\report.pdf')).toEqual({ stem: 'docs\\report', extension: '.pdf' })
  })
})

describe('fitAttachmentName', () => {
  test('the square caption fits as one unit with the extension adjacent', () => {
    expect(fitAttachmentName('quarterly-report-final.pdf', 44, 10)).toBe('qu….pdf')
    expect(fitAttachmentName('quarterly-report-final.docx', 44, 10)).toBe('q….docx')
    expect(fitAttachmentName('notes.txt', 44, 10)).toBe('notes.txt')
  })

  test('the sent file chip keeps more stem and the whole extension', () => {
    const fitted = fitAttachmentName('quarterly-report-final-approved-v2.pdf', 202, 13)
    expect(fitted.endsWith('….pdf')).toBe(true)
    expect(fitted.length).toBeGreaterThan(15)
    expect(fitted.length).toBeLessThan('quarterly-report-final-approved-v2.pdf'.length)
  })

  test('the audio chip budget, net of the duration label, keeps the extension', () => {
    const fitted = fitAttachmentName('quarterly-review-recording-final.mp3', 202 - 6 - '12:34'.length * 7, 13)
    expect(fitted.endsWith('….mp3')).toBe(true)
    expect(fitted.length).toBeLessThan('quarterly-review-recording-final.mp3'.length)
  })

  test('a joined character at the cut stays whole', () => {
    expect(fitAttachmentName('🇯🇵quarterly-report.pdf', 40, 10)).toBe('🇯🇵….pdf')
    expect(fitAttachmentName('😀quarterly-report.pdf', 30, 10)).toBe('😀….pdf')
  })

  test('names without a short extension return unchanged', () => {
    expect(fitAttachmentName('.gitignore', 44, 10)).toBe('.gitignore')
    expect(fitAttachmentName('README', 44, 10)).toBe('README')
  })
})
