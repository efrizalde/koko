// A rendered Markdown table with its copy menu (#253): the native table
// node does not expose cells, so the menu serializes the Markdown source
// segment (`tableCopy.ts` in the shared client) as Markdown, CSV, HTML or
// spreadsheet-ready text. The trigger rests invisible over the table's
// top-right corner and reveals on hover, keyboard focus, or while its menu
// is open, like the user bubble's hover footer; a copied confirmation swaps
// the glyph to a check briefly, and a failure names its format in a problem
// row under the table.
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { tableCopyPayload, type ParsedTable, type TableCopyFormat } from '../../../../packages/koko-client/src/tableCopy.ts'
import { Icon } from '../icons.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { useControls } from '../kit/controls.ts'
import { revealTransform } from '../motion/kit.tsx'
import { Menu, MenuItem, MenuLabel, Tip } from '../nav/overlay.tsx'
import { writeClipboardHtml, writeClipboardText } from '../platform/os.ts'
import { useTheme } from '../ui.tsx'
import { useTranscriptRowLease } from './Window.tsx'
import { T } from './glyphs.ts'
import { SwapOnChange } from './motion.tsx'

const FORMATS: { format: TableCopyFormat; label: string; description: string }[] = [
  { format: 'markdown', label: 'Markdown', description: 'Pipe table, as written' },
  { format: 'csv', label: 'CSV', description: 'Comma-separated values' },
  { format: 'html', label: 'HTML', description: 'Rich table for docs and mail' },
  { format: 'spreadsheet', label: 'Spreadsheet', description: 'Tab-separated, paste-ready' },
]
const FORMAT_NAMES: Record<TableCopyFormat, string> = { markdown: 'Markdown', csv: 'CSV', html: 'HTML', spreadsheet: 'spreadsheet text' }

/** Write one format to the clipboard; the HTML format carries its plain-text fallback with it. */
export async function copyTableFormat(table: ParsedTable, format: TableCopyFormat): Promise<void> {
  const payload = tableCopyPayload(table, format)
  if (payload.html !== undefined) await writeClipboardHtml(payload.html, payload.text)
  else await writeClipboardText(payload.text)
}

export const TableBlock = memo(function TableBlock({ table, copy = copyTableFormat, children }: {
  table: ParsedTable
  /** The clipboard write, injectable for tests. */
  copy?: (table: ParsedTable, format: TableCopyFormat) => Promise<void>
  children: ReactNode
}) {
  const t = useTheme()
  const c = useControls()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [failure, setFailure] = useState<{ format: TableCopyFormat; error: unknown } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The menu and its problem row live in this row: keep it mounted while either shows.
  useTranscriptRowLease(open || copied || failure !== null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  const shown = hover || focused || open || copied
  const run = (format: TableCopyFormat) => {
    setFailure(null)
    void copy(table, format).then(
      () => {
        setCopied(true)
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 1400)
      },
      (error) => {
        // The problem row under the table is the surface; no toast on top of it.
        setFailure({ format, error })
      },
    )
  }
  return (
    <div
      testId="table-block"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{ display: 'flex', flexDirection: 'column', position: 'relative', minWidth: 0 }}
    >
      {children}
      <div
        testId="table-copy-reveal"
        paintTransform={revealTransform(shown, false)}
        style={{ position: 'absolute', top: 4, right: 4, display: 'flex', ...(shown ? {} : { pointerEvents: 'none' as const }) }}
      >
        <Menu
          testId="table-copy"
          align="end"
          fit="switch"
          minWidth={224}
          onOpenChange={setOpen}
          trigger={(menuOpen) => (
            <Tip label={copied ? 'Copied' : 'Copy table'} size={24}>
              <div
                role="button"
                aria-label={copied ? 'Copied' : 'Copy table'}
                aria-haspopup="menu"
                aria-expanded={menuOpen || undefined}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 6,
                  borderWidth: 1, borderColor: t.cardEdge, backgroundColor: t.v('--popover'), cursor: 'pointer',
                  ...(menuOpen ? { backgroundColor: t.buttonSecondaryHover } : {}),
                  hover: { backgroundColor: t.buttonSecondaryHover },
                  active: { backgroundColor: t.buttonSecondaryHover },
                  focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
                }}
              >
                <SwapOnChange kind="icon" active={copied ? 'check' : 'copy'}>
                  <Icon source={copied ? T.check : T.copy} size={13.5} color={copied ? t.green : t.iconSecondary} style={{ pointerEvents: 'none' }} />
                </SwapOnChange>
              </div>
            </Tip>
          )}
        >
          <MenuLabel>Copy table</MenuLabel>
          {FORMATS.map(({ format, label, description }) => (
            <MenuItem key={format} id={format} testId={`table-copy-${format}`} icon={T.copyTable} motion="copyTable" label={label} description={description} onSelect={() => run(format)} />
          ))}
        </Menu>
      </div>
      {failure && (
        <div style={{ marginTop: 8 }}>
          <ProblemLine
            testId="table-copy-problem"
            error={failure.error}
            action={`copy the table as ${FORMAT_NAMES[failure.format]}`}
            retry={() => run(failure.format)}
          />
        </div>
      )}
    </div>
  )
})
