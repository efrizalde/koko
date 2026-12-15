type Click = { modifiers?: { ctrl?: boolean; cmd?: boolean } }

export const browserClick = (event: Click) => !!(event.modifiers?.ctrl || event.modifiers?.cmd)

// Native markdown emits only the URL on linkClick. Its parent receives the
// modifiers on mouseDown, including when the click is inside a streamed reply.
export function linkClicks(open: (url: string, browser: boolean) => void) {
  let browser = false
  return {
    onMouseDown(event: Click) { browser = browserClick(event) },
    onLinkClick(event: Click & { value?: string }) {
      const external = event.modifiers ? browserClick(event) : browser
      browser = false
      if (event.value) open(event.value, external)
    },
  }
}
