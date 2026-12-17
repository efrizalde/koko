// The document's floating toolbar (desktop `NoteToolbar.tsx`): one slim material bar
// at the top of the page. Block style (Body ⌄), bold and italic, then checklist,
// bullets, code block, quote, link and image, then the outline. It is the page's
// only formatting control; strikethrough and inline code keep their shortcuts and
// Markdown rules. The link button turns the bar into the link field.
import { CheckListIcon, Image01Icon, LeftToRightListBulletIcon, Link01Icon, QuoteDownIcon, SourceCodeSquareIcon, TextAlignLeftIcon, TextBoldIcon, TextItalicIcon } from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { glyph } from '../icons.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { Menu, MenuItem } from '../nav/overlay.tsx'
import { ink, useTheme } from '../ui.tsx'
import { over } from '../theme.ts'
import { FormatButton, LinkField } from '../editor/FormatBar.tsx'
import type { IconMotion } from '../motion/iconMotion.ts'
import { SLASH_ICON } from '../editor/icons.ts'
import type { EditorState } from '../editor/RichEditor.tsx'
import { TURN_INTO_ITEMS } from '../editor/slash.ts'
import { notesTokens } from './kit.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'

const icons = { bold: glyph(TextBoldIcon), italic: glyph(TextItalicIcon), checklist: glyph(CheckListIcon), bullet: glyph(LeftToRightListBulletIcon), code: glyph(SourceCodeSquareIcon), quote: glyph(QuoteDownIcon), outline: glyph(TextAlignLeftIcon), link: glyph(Link01Icon), image: glyph(Image01Icon) }

export function Toolbar({ state, command, outlineOn, toggleOutline, image }: {
  state: EditorState | null
  command: (command: Record<string, unknown>) => unknown
  outlineOn?: boolean
  toggleOutline?: () => void
  image?: () => void
}) {
  const t = useTheme()
  const g = useGlass()
  const k = notesTokens(t)
  const [linking, setLinking] = useState(false)
  const dark = t.variant === 'dark'
  const block = state?.block ?? 'text'
  const blockTitle = TURN_INTO_ITEMS.find(item => item.id === block)?.title ?? 'Body'
  const run = (cmd: Record<string, unknown>) => { command(cmd); command({ cmd: 'focus' }) }
  const toggle = (id: string) => run({ cmd: 'toggle', block: id })
  const separator = <div style={{ width: 1, height: 16, flexShrink: 0, marginLeft: 4, marginRight: 4, backgroundColor: k.hair }} />
  const button = (label: string, icon: string, motion: IconMotion, active: boolean | undefined, onClick: () => void, shortcut?: string, testId?: string) =>
    <FormatButton testId={testId ?? `note-format-${label.toLowerCase().replaceAll(' ', '-')}`} label={label} icon={icon} motion={motion} shortcut={shortcut} active={active} onClick={onClick} size="sm" iconSize={15} />
  return <div testId="note-toolbar" role="toolbar" aria-label="Format" backdrop={frostBackdrop(g, 'pills', 12)} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 2, height: 38, paddingLeft: 5, paddingRight: 5, borderRadius: 12, borderWidth: g.on ? 1 : 0.5, borderColor: g.on ? g.pillRim : dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.12)', backgroundColor: frostFill(g, 'pills', dark ? over(ink(t, 0.1176), t.surface) : t.surface), ...(g.on ? {} : { boxShadow: dark ? { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -8, color: 'rgba(0, 0, 0, 0.6)' } : { offsetX: 0, offsetY: 10, blurRadius: 30, spreadRadius: -10, color: 'rgba(0, 0, 0, 0.2)' } }) }}>
    <GlassEdge radius={12} color={g.frostHighlight} />
    {linking ? <LinkField initial={state?.link?.href ?? ''} command={command} onDone={() => setLinking(false)} /> : <>
      <Menu testId="note-block-style" sideOffset={8} minWidth={176} trigger={(open) => <PickerChip quiet size="sm" open={open} maxWidth={120} label={`Block style. Now ${blockTitle}`}>{blockTitle}</PickerChip>}>
        {TURN_INTO_ITEMS.map(item => <MenuItem key={item.id} id={item.id} testId={`note-turn-${item.id}`} icon={SLASH_ICON[item.icon]} label={item.title} checked={item.id === block} onSelect={() => { if (item.id !== block) run({ cmd: 'turnInto', block: item.id }) }} />)}
      </Menu>
      {separator}
      {button('Bold', icons.bold, 'bold', state?.marks.bold, () => run({ cmd: 'mark', mark: 'bold' }), '⌘B')}
      {button('Italic', icons.italic, 'italic', state?.marks.italic, () => run({ cmd: 'mark', mark: 'italic' }), '⌘I')}
      {separator}
      {button('Checklist', icons.checklist, 'checklist', block === 'checklist', () => toggle('checklist'), '⌘⇧9')}
      {button('Bullet list', icons.bullet, 'bulletList', block === 'bullet', () => toggle('bullet'), '⌘⇧8')}
      {button('Code block', icons.code, 'codeBlock', block === 'code', () => toggle('code'), '⌘⌥C')}
      {button('Quote', icons.quote, 'quoteBlock', state?.quote, () => toggle('quote'), '⌘⇧B')}
      {button(state?.link ? 'Edit link' : 'Add link', icons.link, 'addLink', !!state?.link, () => { command({ cmd: 'selectLink' }); setLinking(true) })}
      {image && button('Add image', icons.image, 'addImage', false, image)}
      {toggleOutline && <>{separator}{button(outlineOn ? 'Collapse the outline' : 'Keep the outline open', icons.outline, 'outlineToggle', outlineOn, toggleOutline, undefined, 'note-format-outline')}</>}
    </>}
  </div>
}
