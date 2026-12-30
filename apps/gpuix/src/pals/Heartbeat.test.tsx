import { expect, test } from 'bun:test'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import type { Quote } from '../composer/quotes.ts'
import { onComposerInsertQuote } from '../composer/store.ts'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { ThemeProvider } from '../ui.tsx'
import { formatHeartbeatInterval, HeartbeatCard } from './Heartbeat.tsx'

function samplePal(patch: Partial<Pal> = {}): Pal {
  return {
    id: 'riri',
    version: 1,
    status: 'active',
    home_dir: '/tmp/pals/riri',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    canonical_thread_id: 'thread-riri',
    thread_ids: ['thread-riri'],
    profile: {
      name: 'Riri',
      description: '',
      avatar: { kind: 'preset', id: 'riri' },
      soul: '',
      user_context: '',
      system_prompt: '',
      capabilities: {
        memory: true,
        tasks: true,
        automations: false,
        own_skills: false,
        browser: true,
        model: { provider: { kind: 'claude-code', instance: 'default' }, model: 'claude-sonnet-4-5', effort: 'high' },
      },
    },
    heartbeat: {
      revision: 1,
      enabled: true,
      interval_minutes: 60,
      quiet_start: 0,
      quiet_end: 8,
      next_at: null,
      intentions: [],
      history: [],
      month_tokens: 100,
      preview: 'Revisit an idea',
      message: {
        id: 'hb-1',
        thread_id: 'thread-riri',
        at: '2026-12-26T08:00:00Z',
        text: 'Pick one task you have been putting off and we can break it into three steps.',
        reason: 'A saved idea was due',
      },
    },
    ...patch,
  }
}

test('formatHeartbeatInterval formats minutes and hours cleanly', () => {
  expect(formatHeartbeatInterval(30)).toBe('30m')
  expect(formatHeartbeatInterval(60)).toBe('1h')
  expect(formatHeartbeatInterval(90)).toBe('1h 30m')
  expect(formatHeartbeatInterval(240)).toBe('4h')
  expect(formatHeartbeatInterval(1440)).toBe('24h')
})

test('HeartbeatCard renders nothing without a matching message', () => {
  const h = harness()
  try {
    const noMessage = samplePal({ heartbeat: { ...samplePal().heartbeat!, message: null } })
    h.render(<ThemeProvider><HeartbeatCard pal={noMessage} threadId="thread-riri" /></ThemeProvider>)
    expect(h.find('pal-heartbeat-message')).toBeUndefined()

    h.render(<ThemeProvider><HeartbeatCard pal={samplePal()} threadId="other-thread" /></ThemeProvider>)
    expect(h.find('pal-heartbeat-message')).toBeUndefined()
  } finally {
    h.close()
  }
})

test('HeartbeatCard renders boxless in-flow prose with inline reason and grouped actions', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><HeartbeatCard pal={samplePal()} threadId="thread-riri" /></ThemeProvider>)
    const card = h.find('pal-heartbeat-message')
    expect(card).toBeDefined()
    const style = h.style(card!)
    expect(style.backgroundColor).toBeUndefined()
    expect(style.borderWidth).toBeUndefined()

    expect(h.find('pal-heartbeat-reason')).toBeDefined()
    expect(h.text()).toContain('A saved idea was due')
    expect(h.find('pal-heartbeat-reply')).toBeDefined()
    expect(h.find('pal-heartbeat-explore')).toBeDefined()
    expect(h.find('pal-heartbeat-later')).toBeDefined()
    expect(h.find('pal-heartbeat-more')).toBeDefined()
    expect(h.find('pal-heartbeat-dismiss')).toBeDefined()
    expect(h.text()).not.toContain('Why this?')
  } finally {
    h.close()
  }
})

test('HeartbeatCard Reply inserts a quote into the thread composer', () => {
  const h = harness()
  const received: Quote[] = []
  const off = onComposerInsertQuote('thread:thread-riri', (quote) => {
    received.push(quote)
    return true
  })
  try {
    const pal = samplePal()
    h.render(<ThemeProvider><HeartbeatCard pal={pal} threadId="thread-riri" /></ThemeProvider>)
    h.fire(h.find('pal-heartbeat-reply')!, { eventType: 'click' })
    expect(received.length).toBe(1)
    expect(received[0]!.id).toBe('hb-1')
    expect(received[0]!.sourceThreadId).toBe('thread-riri')
    expect(received[0]!.text).toBe(pal.heartbeat!.message!.text)
  } finally {
    off()
    h.close()
  }
})
