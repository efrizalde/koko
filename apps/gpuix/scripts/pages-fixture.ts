/** Deterministic, in-memory RPC fixture. No GitHub or real daemon writes. */
import { timelinePage } from '../src/pulls/verify.fixture.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION } from '../../../packages/koko-client/src/types.ts'
import type { PrDetailResult, PrFile, PrReviewEntry, PullRequest, UsageRow, ProviderKind } from '../../../packages/koko-client/src/types.ts'
import { combine } from '../src/usage/activity.ts'

export function pagesFixture() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-pages-'))
  const now = new Date().toISOString()
  const project = { id: 'pages-fixture', name: 'Koko fixture', path: '/tmp/koko-pages-fixture', is_git: true, created_at: now, updated_at: now }
  const pr: PullRequest = { number: 108, title: 'Preserve reading position while streaming', url: 'https://example.com/pull/108', state: 'OPEN', head: 'fix/reading-position', base: 'main', is_draft: false, author: 'reviewer', updated_at: now, created_at: now, additions: 240, deletions: 28, mergeable: 'MERGEABLE', review_decision: 'APPROVED', checks_summary: { total: 3, passed: 2, failed: 0, pending: 1, skipped: 0 }, labels: [{ name: 'performance', color: '4285f4' }] }
  const detail: PrDetailResult = { pull_request: pr, body: '## Summary\n\nPreserve the reader’s position while a turn streams.\n\n- Stable rows keep their identity.\n- A bounded native list keeps old messages reachable.\n- Keyboard navigation remains immediate.\n\n### Verification\n\nChecked selection, wrapping, and follow behavior.', head_sha: '1234567890abcdef', reviewers: ['teammate'], checks: [{ name: 'Typecheck', status: 'COMPLETED', conclusion: 'SUCCESS', url: '' }, { name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS', url: '' }, { name: 'Native visual verification', status: 'IN_PROGRESS', conclusion: '', url: '' }], changed_files: 65, merge_state_status: 'CLEAN', reviews: [{ login: 'teammate', state: 'APPROVED' }], comment_count: 45 }
  const files: PrFile[] = Array.from({ length: 30 }, (_, i) => ({ path: `src/components/Transcript${i}.tsx`, old_path: null, status: 'modified', additions: 1200, deletions: 1200, patch_truncated: false, patch: `@@ -1,1200 +1,1200 @@\n${Array.from({ length: 1200 }, (_, j) => `-const row${j} = renderOld(${j});\n+const row${j} = renderStable(${j});`).join('\n')}` }))
  const entries: PrReviewEntry[] = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, author: i % 2 ? 'teammate' : 'reviewer', body: `### Finding ${i + 1}\n\nKeep this row stable while streaming.\n\n\`row.id\` should survive a refresh.\n\n- Preserve focus\n- Preserve selection\n- Recheck wrapping`, state: i % 2 ? 'COMMENTED' : 'APPROVED', path: i % 3 ? null : 'src/components/Transcript.tsx', line: i % 3 ? null : i + 1, side: 'RIGHT', url: '', updated_at: now }))
  const agents: [ProviderKind, string, number, number][] = [
    ['claude-code', 'claude-opus-5-5', .78, 3200], ['codex', 'gpt-6.2-sol', .32, 6700],
    ['omp', 'openai-codex/gpt-6.3-astra', .54, 4100], ['antigravity', 'claude-sonnet-5-5-high', .21, 2100],
  ]
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString()
  const resetsSoon = Math.floor(Date.now() / 1000) + 5400
  const resetsWeek = Math.floor(Date.now() / 1000) + 3 * 86_400
  const pooledLimits = {
    providers: [{ provider: 'claude-code', limits: [{ name: 'five_hour', used_percent: 62, window_minutes: 300, resets_at: resetsSoon }], updated_at: now, source: 'live', plan: 'Max' }],
    accounts: [
      { provider: 'claude-code', instance: 'default', account_key: 'claude-code:person@example.com', machine_id: 'laptop', machine_name: 'Laptop', pooled_from: ['Laptop', 'Studio'], plan: 'Max', updated_at: now, source: 'live', reset_credits: { available: 2, redeemable: true }, limits: [{ name: 'five_hour', used_percent: 62, window_minutes: 300, resets_at: resetsSoon }, { name: 'seven_day', used_percent: 41, window_minutes: 10080, resets_at: resetsWeek }] },
      { provider: 'codex', instance: 'default', account_key: 'codex:person@example.com', machine_id: 'studio', machine_name: 'Studio', pooled_from: ['Studio'], plan: 'Plus', updated_at: twoHoursAgo, source: 'stored', stale: 'from_last_run', limits: [{ name: 'five_hour', used_percent: 88, window_minutes: 300, resets_at: resetsSoon }, { name: 'seven_day', used_percent: 73, window_minutes: 10080, resets_at: resetsWeek }] },
    ],
    refreshing: [],
    machines: [
      { machine_id: 'laptop', name: 'Laptop', reachable: true, updated_at: now, stale: false },
      { machine_id: 'studio', name: 'Studio', reachable: false, updated_at: twoHoursAgo, stale: true },
    ],
    quota_sources: [
      { id: 'q1', name: 'Team quota', provider: 'codex', ok: true, updated_at: now },
      { id: 'q2', name: 'Lab quota', provider: 'claude-code', ok: false, error: 'The quota source answered 503.', updated_at: twoHoursAgo },
    ],
  }
  let problem: 'missing' | 'auth' | null = null
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, server) { if (server.upgrade(req)) return; return new Response('Not found', { status: 404 }) },
    websocket: {
      message(ws, raw) {
        const message = JSON.parse(String(raw)) as { id: string; method: string; params: Record<string, unknown> }
        calls.push(message.method)
        let result: unknown = {}
        let error: string | undefined
        switch (message.method) {
          case 'daemon.info': result = { protocol_version: PROTOCOL_VERSION, environment_id: 'pages-fixture', version: 'fixture' }; break
          case 'projects.list': result = { projects: [project] }; break
          case 'threads.list': result = { threads: [], activity: [] }; break
          case 'providers.list': result = { providers: [] }; break
          case 'providers.accounts.list': result = { accounts: [{ provider: { kind: 'claude-code', instance: 'default' }, name: 'Person', status: 'signed_in', is_default: true, projects: [], managed: false, can_sign_out: true, key: 'claude-code:person@example.com', identity: { email: 'person@example.com', plan: 'Max' } }] }; break
          case 'settings.get': result = { default_provider: 'claude-code', default_permission_mode: 'supervised', usage: { model_prices: [{ model: 'claude-opus-5-5', input_per_million: 5, output_per_million: 25, cache_read_per_million: 0.5 }], model_mappings: [{ from: 'claude-opus-5-5-preview', to: 'claude-opus-5-5' }] } }; break
          case 'settings.update': result = (message.params as { settings: unknown }).settings; break
          case 'events.subscribe': result = { subscription_id: 'fixture', head_seq: 0, replay_ready: true }; break
          case 'usage.limits': result = pooledLimits; break
          case 'usage.quota_sources.get': result = { sources: [{ id: 'q1', name: 'Team quota', url: 'https://example.com/quota', provider: 'codex', has_bearer: true }, { id: 'q2', name: 'Lab quota', url: 'https://lab.example.com/quota', provider: 'claude-code' }], status: pooledLimits.quota_sources }; break
          case 'usage.quota_sources.set': result = { sources: (message.params as { sources: { id?: string; name: string; url: string; provider: string; instance?: string }[] }).sources.map((source, i) => ({ id: source.id ?? `q${i + 1}`, name: source.name, url: source.url, provider: source.provider, instance: source.instance })), status: pooledLimits.quota_sources }; break
          case 'usage.reset_credit.redeem': result = { message: 'The provider reset the window. New limits arrive on the next read.' }; break
          case 'usage.summary': {
            const { since, group_by, utc_offset_minutes, split_by_provider } = message.params
            const start = typeof since === 'string' ? Date.parse(since) : 0
            const end = Date.parse(now)
            const rows: UsageRow[] = []
            for (const [index, [provider, model, price, input]] of agents.entries()) {
              const parts: UsageRow[] = []
              for (let i = 0; i < 30 * 24; i++) {
                const at = end - i * 3600_000
                if (at < start) break
                const n = Math.floor((Math.sin(i * 3.7 + index) + 1) * (Math.cos(i / 9 + index * 4) + 1.2) * (4 - index))
                if (!n) continue
                const key = group_by === 'day_hour' ? new Date(at + Number(utc_offset_minutes ?? 0) * 60_000).toISOString().slice(0, 13)
                  : group_by === 'day' ? new Date(at).toISOString().slice(0, 10) : group_by === 'model' ? model
                  : group_by === 'project' ? index % 2 ? 'Desktop' : 'Workspace' : provider
                parts.push({ key, provider: split_by_provider ? provider : undefined, turns: n, cost_usd: n * price, cost_estimated: index > 0,
                  usage: { input_tokens: n * input, output_tokens: n * (1500 - index * 240), cache_read_tokens: n * (8000 + index * 3400), cache_write_tokens: index ? 0 : n * 300 } })
              }
              rows.push(...combine(parts, ''))
            }
            result = { rows: split_by_provider ? rows : combine(rows, ''), total: combine(rows, '', () => 'total')[0], machines: pooledLimits.machines }; break
          }
          case 'github.pr.list':
            if (problem) error = problem === 'missing' ? 'gh: command not found' : 'authentication required; run gh auth login'
            else result = { pull_requests: Array.from({ length: 30 }, (_, i) => ({ ...pr, number: 108 + i, title: i ? `Review change ${i}` : pr.title })) }
            break
          case 'github.pr.detail': result = { ...detail, pull_request: { ...pr, number: Number(message.params.number) } }; break
          case 'github.pr.page': if (message.params.kind === 'timeline') { result = timelinePage(new Date().toISOString(), typeof message.params.cursor === 'string' ? message.params.cursor : undefined); break }
            result = { files: message.params.kind === 'files' ? files : [], entries: message.params.kind === 'files' ? [] : entries, page: message.params.page ?? 1, has_more: (Number(message.params.page) || 1) < 3 }; break
          default: if (!['events.unsubscribe', 'ping'].includes(message.method)) error = `Fixture rejects ${message.method}`
        }
        ws.send(JSON.stringify(error ? { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error } } : { jsonrpc: '2.0', id: message.id, result }))
      },
    },
  })
  const url = `ws://127.0.0.1:${server.port}/ws`
  const artifacts = [
    path.join(homedir(), 'Library/Application Support/koko-gpuix', `workspace-${createHash('sha1').update(url).digest('hex').slice(0, 12)}.json`),
    path.join(homedir(), 'Library/Caches/koko-gpuix', `providers-${url.replace(/[^a-z0-9]+/gi, '_')}.json`),
  ].map(file => ({ file, before: existsSync(file) ? readFileSync(file) : null }))
  return {
    env: { KOKO_URL: url, KOKO_TOKEN: 'local-fixture', GPUIX_BACKGROUND: '1', KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch },
    calls,
    problem: (kind: typeof problem) => { problem = kind },
    close: () => {
      server.stop(true)
      rmSync(scratch, { recursive: true, force: true })
      // Call after closing the app so its deferred preferences cannot recreate files.
      for (const { file, before } of artifacts) {
        if (before) writeFileSync(file, before)
        else if (existsSync(file)) unlinkSync(file)
      }
    },
  }
}
