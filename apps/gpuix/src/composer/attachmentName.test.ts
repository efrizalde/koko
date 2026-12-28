import { describe, expect, test } from 'bun:test'
import { splitAttachmentName } from './attachmentName.ts'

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
