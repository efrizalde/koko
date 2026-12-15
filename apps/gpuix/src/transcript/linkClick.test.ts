import { expect, test } from 'bun:test'
import { linkClicks } from './linkClick.ts'

test('native markdown link clicks inherit only the current press modifiers', () => {
  const opened: boolean[] = []
  const links = linkClicks((_, browser) => opened.push(browser))
  const link = { value: 'https://gitlab.com/org/repo/-/merge_requests/2' }
  links.onMouseDown({ modifiers: { ctrl: true } })
  links.onLinkClick(link)
  links.onLinkClick(link)
  links.onMouseDown({ modifiers: { cmd: true } })
  links.onLinkClick(link)
  links.onMouseDown({ modifiers: { ctrl: true } })
  links.onMouseDown({})
  links.onLinkClick(link)
  expect(opened).toEqual([true, false, true, false])
})
