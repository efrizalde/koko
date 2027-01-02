/** Deterministic, in-memory RPC fixture. No GitHub or real daemon writes. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION } from '../../../../packages/koko-client/src/types.ts'
import { stateDetail, type PrState } from './verify.states.ts'
import { ACTION_PULLS, actionRun, actionRuns, bitbucketPipeline, gitlabPipeline } from './verify.actions-fixture.ts'
import { issueDetail, issueList } from './verify.issues-fixture.ts'
import type { PrDetailResult, PrFile, PrReviewEntry, PrTimelineEvent, PullRequest, UsageRow } from '../../../../packages/koko-client/src/types.ts'

export function actionFixture(options: { /** A TypeScript and a Rust file with real source, for the Changes view's syntax colours. */ syntax?: boolean; /** A TypeScript file with long lines, for the Changes view's Wrap lines. */ wrap?: boolean; /** With `wrap`: a second hunk of this many long added lines, for scroll timing. */ wrapLines?: number; long?: boolean; horizontal?: boolean; picker?: boolean; paged?: boolean; slowFiles?: boolean; /** Extra running checks beyond the one in the base fixture. */ running?: number; /** A group project of three repositories (ADE-79): api and docs both have #108, web fails, infra is skipped. */ group?: boolean; /** ADE-85 list and Timeline: a group project of three repositories with pull requests in every readiness group, and a timeline history. */ readiness?: boolean; /** 65 distinct files in folders, with short patches (30 a page), for the Changes tab. */ changes?: boolean; /** A verdict state of the detail page (`verify.states.ts`). */ state?: PrState; /** ADE-97: 100 runs over 24 branches and a 40-job run, for the Actions performance check. */ actionsBig?: boolean; /** ADE-112: the linked thread is the project's Coordinator, so the dock has its Project panel. */ coordinator?: boolean; /** #247: the pull request is on github.com/acme/api and its checks link to Actions jobs and to another app's page. */ checkLinks?: boolean; /** `github.pr.list` fails this way until `problem(null)`. */ problem?: 'missing' | 'auth' | 'auth-text' | 'not-found' | 'not-found-generic' | 'rate-limit' | 'other'; /** The timeline's last comment holds an image (`/github/image`). */ images?: boolean; /** #297 §6: the linked conversation's turns each carry a pull request card (open and ready, merged, failing checks, gh missing, draft, running checks, closed, no checks, conflicts). */ prCards?: boolean; gitlab?: boolean; bitbucket?: boolean; remote?: string; /** Extra background worker threads listed alongside the linked thread for concurrent synthetic live event workloads. */ workers?: number; /** Daemon-accurate live routing: global subscriptions receive every thread's events, thread subscriptions only their own, and opted-in live tool output deltas group into one frame. Default off keeps the original single-thread fixture behavior. */ liveRouting?: boolean; /** #426: a stored review guide for #108, fresh for its head or stale. Default: no guide. */ guide?: 'fresh' | 'stale' } = {}) {
  const pipeline = options.gitlab ? gitlabPipeline() : options.bitbucket ? bitbucketPipeline() : null
  const actionRunList = pipeline ? [pipeline.run] : actionRuns(options.actionsBig)
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-pages-'))
  const now = new Date().toISOString()
  const members = (options.readiness ? READINESS_REPOS : ['api', 'web', 'docs', 'infra']).map(path => ({ path, name: path, status: 'ok' as const }))
  const project = options.group || options.readiness
    ? { id: 'pages-fixture', name: 'Acme', path: '/tmp/koko-pages-fixture', is_git: false, kind: 'group' as const, members, created_at: now, updated_at: now }
    : { id: 'pages-fixture', name: 'Koko fixture', path: '/tmp/koko-pages-fixture', is_git: true, created_at: now, updated_at: now, ...(options.remote || options.prCards ? { repo: { remote: options.remote ?? 'github.com/acme/app' } } : {}) }
  const lead = options.coordinator ? { coordinator_project_id: project.id } : {}
  const thread = { id: 'linked', project_id: project.id, title: 'Linked conversation', provider: { kind: 'codex', instance: 'default' }, status: 'idle', permission_mode: 'supervised', last_seq: 0, created_at: now, updated_at: now, ...lead }
  const workerIds = Array.from({ length: options.workers ?? 0 }, (_, i) => `worker-${i + 1}`)
  const workerThreads = workerIds.map((id, i) => ({ id, project_id: project.id, title: `Background worker ${i + 1}`, provider: { kind: 'codex', instance: 'default' }, status: 'running', permission_mode: 'supervised', last_seq: 0, created_at: now, updated_at: now }))
  if (options.horizontal) writeFileSync(path.join(scratch, 'gpuix-ui.json'), JSON.stringify({ 'koko.split-view.v2': { version: 2, root: { kind: 'leaf', id: 'main', threadId: thread.id }, focusedPaneId: 'main', groups: { main: { threadId: thread.id, tabs: [{kind:'chat'}, {kind:'pr', projectId: project.id, number:108, ...(options.group ? {repo:'api'}:{})}], active: `pr:${project.id}${options.group ? '/api':''}:108`, preview: null } } } }))
  if (options.prCards) writeFileSync(path.join(scratch, 'gpuix-ui.json'), JSON.stringify({ 'koko.split-view.v2': { version: 2, root: { kind: 'leaf', id: 'main', threadId: thread.id }, focusedPaneId: 'main', groups: { main: { threadId: thread.id, tabs: [{ kind: 'chat' }], active: 'chat', preview: null } } } }))
  const subscribers = new Map<string, (event: object) => void>()
  type RoutedSub = { send: (data: string) => void; threadId?: string; includeToolOutput: boolean; shared: boolean; floorSeq: number }
  const routedSubs = new Map<string, RoutedSub>()
  const liveStats = { emitted: 0, notifications: 0, deliveries: 0, grouped: 0, sendFailures: 0, droppedNoSubscriber: 0 }
  let streamSeq=0
  let turn = 0
  const dispatch = (event: object, route: { threadId: string; seq: number; kind?: string }) => {
    liveStats.emitted++
    if (!options.liveRouting) {
      for (const send of subscribers.values()) { send(event); liveStats.notifications++; liveStats.deliveries++ }
      return
    }
    const targets = [...routedSubs.entries()].filter(([, sub]) => (sub.threadId === undefined || sub.threadId === route.threadId) && route.seq > sub.floorSeq)
    if (!targets.length) { liveStats.droppedNoSubscriber++; return }
    const notify = (id: string, sub: RoutedSub, additional: string[] = []) => {
      const params: Record<string, unknown> = { subscription_id: id, event }
      if (additional.length) params.additional_subscription_ids = additional
      try {
        sub.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params }))
        liveStats.notifications++
        liveStats.deliveries += 1 + additional.length
        if (additional.length) liveStats.grouped++
      } catch { liveStats.sendFailures++ }
    }
    // Only live tool output deltas share a frame, and only among opted-in
    // subscriptions that would receive the exact same payload shape.
    if (targets.length < 2 || route.kind !== 'tool_call_output_delta') {
      for (const [id, sub] of targets) notify(id, sub)
      return
    }
    const groups: { includeToolOutput: boolean; members: [string, RoutedSub][] }[] = []
    for (const [id, sub] of targets) {
      if (!sub.shared) { notify(id, sub); continue }
      let group = groups.find(g => g.includeToolOutput === sub.includeToolOutput)
      if (!group) { group = { includeToolOutput: sub.includeToolOutput, members: [] }; groups.push(group) }
      group.members.push([id, sub])
    }
    for (const { members } of groups) {
      const [first, ...rest] = members
      if (!first) continue
      notify(first[0], first[1], rest.map(([id]) => id))
    }
  }
  const emit = (payload: object) => {
    const seq = ++streamSeq
    const kind = 'kind' in payload && typeof payload.kind === 'string' ? payload.kind : undefined
    dispatch({ thread_id: thread.id, turn_id: 'stream-turn-' + turn, seq, at: new Date().toISOString(), ...payload }, { threadId: thread.id, seq, kind })
  }
  const emitEvent = (threadId: string, payload: object) => {
    const seq = ++streamSeq
    const kind = 'kind' in payload && typeof payload.kind === 'string' ? payload.kind : undefined
    dispatch({ thread_id: threadId, turn_id: 'stream-turn-' + turn, seq, at: new Date().toISOString(), ...payload }, { threadId, seq, kind })
    return seq
  }
  const params: { method: string; params: Record<string, unknown> }[] = []
  const pr: PullRequest = { number: 108, title: 'Preserve reading position while streaming', url: options.bitbucket ? 'https://bitbucket.org/team/api/pull-requests/108' : options.checkLinks ? 'https://github.com/acme/api/pull/108' : 'https://example.com/pull/108', state: 'OPEN', head: 'fix/reading-position', base: 'main', is_draft: false, author: 'reviewer', updated_at: now, created_at: now, additions: 240, deletions: 28, mergeable: 'MERGEABLE', review_decision: 'APPROVED', checks_summary: options.bitbucket ? { total: 2, passed: 0, failed: 2, pending: 0, skipped: 0 } : { total: 3, passed: 2, failed: 0, pending: 1, skipped: 0 }, labels: [{ name: 'performance', color: '4285f4' }] }
  const detail: PrDetailResult = { pull_request: pr, body: '## Summary\n\nPreserve the reader’s position while a turn streams.\n\n- Stable rows keep their identity.\n- A bounded native list keeps old messages reachable.\n- Keyboard navigation remains immediate.\n\n### Verification\n\nChecked selection, wrapping, and follow behavior.', head_sha: '1234567890abcdef', reviewers: ['teammate'], checks: options.bitbucket ? [{ name: 'Pipeline #42 for Pull Request #108', status: 'COMPLETED', conclusion: 'FAILURE', url: 'https://bitbucket.org/team/api/addon/pipelines/home#!/results/42' }, { name: 'External check', status: 'COMPLETED', conclusion: 'FAILURE', url: 'https://bitbucket.org/other/api/addon/pipelines/home#!/results/9' }] : [{ name: 'Typecheck', status: 'COMPLETED', conclusion: 'SUCCESS', url: options.checkLinks ? 'https://github.com/acme/api/actions/runs/60/job/6005' : '' }, { name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS', url: options.checkLinks ? 'https://vercel.com/acme/api/deployments/1' : '' }, { name: 'Native visual verification', status: 'IN_PROGRESS', conclusion: '', url: '' }, ...Array.from({ length: options.running ?? 0 }, (_, i) => ({ name: `Running job ${i + 2}`, status: 'IN_PROGRESS', conclusion: '', url: '' }))], changed_files: 65, merge_state_status: 'CLEAN', reviews: [{ login: 'teammate', state: 'APPROVED' }], comment_count: 45, ...(options.readiness ? { timeline_counts: TIMELINE_COUNTS } : {}) }
  const files: PrFile[] = Array.from({ length: 30 }, (_, i) => ({ path: `src/components/Transcript${i}.tsx`, old_path: null, status: 'modified', additions: 1200, deletions: 1200, patch_truncated: false, patch: `@@ -1,1200 +1,1200 @@\n${Array.from({ length: 1200 }, (_, j) => `-const row${j} = renderOld(${j});\n+const row${j} = renderStable(${j});`).join('\n')}` }))
  const syntaxFiles: PrFile[] = [{ path: 'src/hooks/useCounter.ts', old_path: null, status: 'modified', additions: 7, deletions: 3, patch_truncated: false, patch: "@@ -1,9 +1,12 @@\n import { useState } from 'react'\n-export function useCounter(start: number): number {\n-  const [count, setCount] = useState(start)\n-  return count\n+export interface CounterOptions { step?: number; label: string }\n+// Returns the count and a stable increment callback.\n+export function useCounter(start: number, options: CounterOptions): [number, () => void] {\n+  const [count, setCount] = useState<number>(start)\n+  const next = () => setCount(c => c + (options.step ?? 1))\n+  console.log(`counter ${options.label} at ${count}`, true, null)\n+  return [count, next]\n }\n \n export const LIMIT = 42" }, { path: 'crates/lookup/src/lib.rs', old_path: null, status: 'modified', additions: 9, deletions: 2, patch_truncated: false, patch: '@@ -1,10 +1,13 @@\n use std::collections::HashMap;\n-pub fn lookup(map: &HashMap<String, u32>, key: &str) -> u32 {\n-    map.get(key).copied().unwrap_or(0)\n+/// Finds a value, or the default when the key is missing.\n+#[derive(Debug, Clone)]\n+pub struct Lookup<\'a> { map: &\'a HashMap<String, u32>, default: u32 }\n+impl<\'a> Lookup<\'a> {\n+    pub fn get(&self, key: &str) -> Option<u32> {\n+        let value = self.map.get(key).copied().unwrap_or(self.default);\n+        println!("found {value:#x} for {key:?}");\n+        Some(value + 1_000)\n+    }\n }\n \n const MAX: usize = 8;' }]
  const wrapFiles: PrFile[] = [{ path: 'src/review/loadReviewThreads.ts', old_path: null, status: 'modified', additions: 6, deletions: 3, patch_truncated: false, patch: "@@ -1,7 +1,10 @@\n import { fetchJson, type RetryPolicy } from './http'\n-export async function loadReviewThreads(owner: string, repo: string, number: number): Promise<ReviewThread[]> {\n-  return fetchJson(`/repos/${owner}/${repo}/pulls/${number}/threads`)\n+/** Loads every review thread of a pull request, following pagination until GitHub reports no further page, and retrying transient failures with the shared policy. */\n+export async function loadReviewThreads(owner: string, repo: string, number: number, policy: RetryPolicy = { attempts: 3, backoffMs: 250, retryOn: [502, 503, 504] }): Promise<ReviewThread[]> {\n+  const threads: ReviewThread[] = []\n+  for (let page = 1, more = true; more; page++) { const batch = await fetchJson<ReviewThread[]>(`/repos/${owner}/${repo}/pulls/${number}/threads?page=${page}&per_page=100`, policy); threads.push(...batch); more = batch.length === 100 }\n+  return threads.filter(thread => !thread.isOutdated || thread.comments.some(comment => comment.author === owner && comment.body.includes('keep'))).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)\n }\n \n-export const MAX_THREADS = 500\n+export const MAX_THREADS = 2_000 // GitHub returns at most 100 threads a page, so this is twenty pages of review history for one pull request\n export type { ReviewThread }" + (options.wrapLines ? `\n@@ -40,0 +43,${options.wrapLines} @@\n${Array.from({ length: options.wrapLines }, (_, i) => `+export const route${i} = createRoute({ path: '/repos/:owner/:repo/pulls/:number/review-threads/${i}', retry: { attempts: 3, backoffMs: 250 }, render: (thread: ReviewThread) => thread.comments.map(comment => comment.body).join(', ') })`).join('\n')}` : '') }]
  // `changes`: distinct paths across the three pages, so the tree and paging can be checked.
  const folders = ['docs/platform-kb', 'docs/superpowers/specs', 'src/components/creator/instagram', 'src/components/landing', 'src/components/legal', 'src/lib', 'supabase/migrations', '.vitest/json']
  const changedFile = (i: number): PrFile => {
    const path = i === 5 ? 'docs/superpowers/specs/2026-10-24-expired-login-redirect-and-a-very-long-specification-name.md' : `${folders[i % folders.length]}/${['Ig', 'Nav', 'Cookie', 'legalVersions', 'output', 'get-new-fans', 'privacy'][i % 7]}${i}${['.tsx', '.ts', '.md', '.json', '.sql'][i % 5]}`
    return { path, old_path: null, status: 'modified', additions: 1 + (i * 7) % 40, deletions: (i * 3) % 12, patch_truncated: false, patch: `@@ -1,3 +1,4 @@\n const a${i} = 1\n-const b${i} = renderOld(${i})\n+const b${i} = renderStable(${i})\n+const c${i} = 3\n export {}` }
  }
  const entries: PrReviewEntry[] = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, author: i % 2 ? 'teammate' : 'reviewer', body: `### Finding ${i + 1}\n\nKeep this row stable while streaming.\n\n\`row.id\` should survive a refresh.\n\n- Preserve focus\n- Preserve selection\n- Recheck wrapping`, state: i % 2 ? 'COMMENTED' : 'APPROVED', path: i % 3 ? null : 'src/components/Transcript.tsx', line: i % 3 ? null : i + 1, side: 'RIGHT', url: '', updated_at: now }))
  const usage = (key: string, n: number): UsageRow => ({ key, turns: n, usage: { input_tokens: n * 2400, output_tokens: n * 1200, cache_read_tokens: n * 8000, cache_write_tokens: n * 300 }, cost_usd: n * .52 })
  // `missing`/`auth`: a daemon's `data.problem` (`signed-out` text alone, as older daemons sent it, is `auth-text`); `other`: a plain gh failure.
  let problem: 'missing' | 'auth' | 'auth-text' | 'not-found' | 'not-found-generic' | 'rate-limit' | 'other' | null = options.problem ?? null
  const GH_PROBLEMS = {
    missing: { message: "The GitHub CLI (gh) isn't installed. Install it from cli.github.com, run gh auth login, and try again. (run gh: program not found)", data: { problem: { kind: 'tool_missing', subject: 'gh', action: { id: 'install_tool', label: 'Install GitHub CLI', params: { tool: 'gh' } }, secondary: { id: 'retry', label: 'Check again' }, detail: 'run gh: program not found', retryable: true } } },
    auth: { message: "gh isn't signed in. Run gh auth login and try again. (gh pr list: To get started with GitHub CLI, please run:  gh auth login)", data: { problem: { kind: 'signed_out', subject: 'gh', action: { id: 'sign_in', label: 'Sign in to GitHub', params: { provider: 'gh' } }, secondary: { id: 'retry', label: 'Check again' }, detail: 'gh pr list: To get started with GitHub CLI, please run:  gh auth login', retryable: true } } },
    // `not-found`: a 404 whose daemon read the active account at failure time; `not-found-generic`: the same 404 with no account read.
    'not-found': { message: "GitHub couldn't find this for the account `work-account`. GitHub answers the same way for a private repository that account can't see, so check the signed-in account or ask for access. (gh pr list: HTTP 404: Not Found)", data: { problem: { kind: 'not_found', subject: 'gh', title: "GitHub couldn't find this", hint: "GitHub couldn't find this for the account `work-account`. GitHub answers the same way for a private repository that account can't see, so check the signed-in account or ask for access.", action: { id: 'sign_in', label: 'Sign in to GitHub', params: { provider: 'gh' } }, secondary: { id: 'retry', label: 'Check again' }, detail: 'gh pr list: HTTP 404: Not Found', retryable: true } } },
    'not-found-generic': { message: "GitHub couldn't find this. GitHub answers the same way for a private repository the signed-in gh account can't see, so check that origin points at GitHub and that the account can see the repository. (gh pr list: HTTP 404: Not Found)", data: { problem: { kind: 'not_found', subject: 'gh', title: "GitHub couldn't find this", detail: 'gh pr list: HTTP 404: Not Found', retryable: true } } },
    'rate-limit': { message: "GitHub rate limit reached. Wait for the limit to reset, then check again. (gh pr list: HTTP 403: API rate limit exceeded for user ID 7)", data: { problem: { kind: 'permission', subject: 'gh_rate_limit', title: 'GitHub rate limit reached', hint: 'Wait until 23:00 UTC for the limit to reset, then check again.', action: { id: 'retry', label: 'Check again', params: { retry_after_seconds: 1800 } }, detail: 'gh pr list: HTTP 403: API rate limit exceeded for user ID 7', retryable: true } } },
  } as const
  const calls: string[] = []
  const actions: Record<string, unknown>[] = []
  let failAction = false
  let empty = false
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, server) {
      // WebKit uses the browser session-ticket path; the in-memory fixture
      // accepts only its nonsecret local credential and never forwards it.
      const headers = { 'access-control-allow-origin': req.headers.get('origin') ?? '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'POST,OPTIONS', 'vary': 'Origin' }
      if (new URL(req.url).pathname === '/session') {
        if (req.method === 'OPTIONS') return new Response(null, { headers })
        if (req.method === 'POST' && req.headers.get('authorization') === 'Bearer local-fixture') return Response.json({ ticket: 'fixture-ticket' }, { headers })
        return new Response('Unauthorized', { status: 401, headers })
      }
      // Images of issues and pull requests (`/github/image`): two real pictures from the repository; an address with
      // "missing" in it is one GitHub didn't share.
      const at = new URL(req.url)
      if (at.pathname === '/github/image') {
        if (req.headers.get('authorization') !== 'Bearer local-fixture') return new Response('token cannot read images', { status: 403 })
        const image = at.searchParams.get('url') ?? ''
        params.push({ method: 'GET /github/image', params: Object.fromEntries(at.searchParams) })
        if (image.includes('missing')) return new Response("GitHub didn't share this image.", { status: 404 })
        const file = image.includes('2222') ? '../../../../assets/readme/gatekeeper-confirm.png' : '../../../../assets/release-background.png'
        return new Response(Bun.file(path.join(import.meta.dir, file)), { headers: { 'content-type': 'image/png' } })
      }
      if (server.upgrade(req)) return
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(ws, raw) {
        const message = JSON.parse(String(raw)) as { id: string; method: string; params: Record<string, unknown> }
        calls.push(message.method)
        params.push({ method: message.method, params: message.params })
        let result: unknown = {}
        let error: string | undefined
        let errorData: unknown
        switch (message.method) {
          case 'daemon.info': result = { protocol_version: PROTOCOL_VERSION, environment_id: 'pages-fixture', version: 'fixture', scopes: [] }; break
          case 'projects.list': result = { projects: [project, ...(options.picker ? [{...project,id:'other-known',kind:'single',members:[],is_git:true,name:'Other known project',space_id:'other-space',repo:{remote:'github.com/acme/other'}}]:[])] }; break
          case 'projects.members.status': result = { members: members.map(m=>({...m,dirty_files:0,remote_url:`git@github.com:acme/${m.path}.git`})), agents_md:false,claude_md:false }; break
          case 'threads.list': result = { threads: [{id:'linked',project_id:project.id,title:'Linked conversation',provider:{kind:'codex',instance:'default'},status:'idle',permission_mode:'supervised',worktree:{branch:pr.head,path:project.path},created_at:now,updated_at:now,...lead}, ...workerThreads], activity: [] }; break
          case 'notes.list': if (options.coordinator) result = { notes: [] }; else error = 'Fixture rejects notes.list'; break
          case 'threads.get': result = { thread, transcript: options.prCards ? prCardTranscript(now) : [], pending_approvals: [] }; break
          case 'queue.list':
          case 'threads.messages.list': result = { messages: [] }; break
          case 'providers.list': result = { providers: [] }; break
          case 'providers.accounts.list': result = { accounts: [] }; break
          case 'settings.get': result = { default_provider: 'claude-code', default_permission_mode: 'supervised', providers: {} }; break
          case 'events.subscribe': {
            const id = `fixture-${message.id}`
            const ready = { subscription_id: id, head_seq: streamSeq }
            if (options.liveRouting) {
              routedSubs.set(id, {
                send: data => { ws.send(data) },
                threadId: typeof message.params.thread_id === 'string' ? message.params.thread_id : undefined,
                includeToolOutput: message.params.include_tool_output !== false,
                shared: message.params.shared_live_tool_output_deltas === true,
                floorSeq: streamSeq,
              })
            } else if (message.params.thread_id === thread.id) {
              subscribers.set(id, event => ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { subscription_id: id, event } })))
            }
            // The client starts a replay deadline when resuming from a cursor.
            // This fixture has no backlog, so finish replay immediately after the acknowledgement.
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ...ready, replay_ready: true } }))
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'events.ready', params: ready }))
            return
          }
          case 'events.unsubscribe': subscribers.delete(String(message.params.subscription_id)); routedSubs.delete(String(message.params.subscription_id)); break
          case 'usage.limits': result = { providers: [], accounts: [], refreshing: [] }; break
          case 'usage.summary': {
            const rows = message.params.group_by === 'day' ? Array.from({ length: 30 }, (_, i) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 29 + i); return usage(d.toISOString().slice(0, 10), 5 + (i * 17) % 50) }) : [usage(message.params.group_by === 'model' ? 'claude-opus-5-5' : 'claude-code', 420), usage(message.params.group_by === 'model' ? 'gpt-6' : 'codex', 260)]
            result = { rows, total: usage('total', 680) }; break
          }
          case 'github.pr.list':
            if(options.picker && message.params.project_id==='other-known') {result={pull_requests:[{...pr,url:'https://github.com/acme/other/pull/108',title:'PR from another Space'}]};break}
            if (problem === 'missing' || problem === 'auth' || problem === 'not-found' || problem === 'not-found-generic' || problem === 'rate-limit') { error = GH_PROBLEMS[problem].message; errorData = GH_PROBLEMS[problem].data }
            else if (problem) error = problem === 'auth-text' ? 'authentication required; run gh auth login' : 'gh pr list: Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host'
            else if(empty) result = {pull_requests:[]}
            else if (options.readiness) result = { pull_requests: readinessPulls(now, String(message.params.state ?? 'open')) }
            else if (options.group) result = {
              pull_requests: [
                { ...pr, repo: 'api', title: 'Add SSO to the API', ...(options.picker ? {url:'https://github.com/acme/api/pull/108'}:{}) },
                { ...pr, repo: 'api', number: 109, title: 'Rate-limit login', updated_at: new Date(Date.now() - 3600_000).toISOString() },
                { ...pr, repo: 'docs', title: 'Document SSO setup', ...(options.picker ? {url:'https://github.com/acme/docs/pull/108'}:{}), updated_at: new Date(Date.now() - 600_000).toISOString() },
              ],
              repos: [
                { repo: 'api', name: 'api' },
                { repo: 'web', name: 'web', error: 'HTTP 401: Bad credentials. Run gh auth login, then refresh.' },
                { repo: 'docs', name: 'docs' },
                { repo: 'infra', name: 'infra', error: 'No GitHub remote', skipped: true },
              ],
            }
            else result = { pull_requests: Array.from({ length: 30 }, (_, i) => ({ ...pr, number: 108 + i, title: i ? `Review change ${i}` : pr.title })) }
            break
          case 'github.pr.guide.get': result = options.guide ? { stale: options.guide === 'stale', guide: { head_sha: options.guide === 'stale' ? 'abcdef1234567890' : detail.head_sha, summary: 'Streaming keeps the reader where they were: stable row identity first, then the bounded list that keeps old messages reachable.', written_at: now, steps: [
            { title: 'Stable row identity', body: 'Start here. Rows keep their identity across a refresh, so the scroll anchor survives new messages.', path: 'src/transcript/rows.ts', start_line: 40, end_line: 96, look_closely: true },
            { title: 'Bounded native list', body: 'The list windows old messages instead of mounting them all. Check the bound against long threads.', path: 'src/transcript/list.ts', start_line: 12, end_line: 58 },
            { title: 'Keyboard navigation', body: 'Focus moves stay immediate while the list re-renders.', path: 'src/nav/keys.ts', start_line: 7, end_line: 31 },
            { title: 'Renamed fixtures', body: 'Mechanical renames only, no behavior change.', mechanical: true },
          ] } } : { guide: null, stale: false }; break
          case 'github.pr.action': actions.push(message.params); if(failAction)error='Fixture action rejected';else result={message:'Done'};break
          case 'github.pr.detail': if (options.prCards) { const card = prCardDetail(detail, Number(message.params.number)); if (card) result = card; else { error = GH_PROBLEMS.missing.message; errorData = GH_PROBLEMS.missing.data } break }
            if ((options.group || options.readiness) && message.params.project_id === project.id && typeof message.params.repo !== 'string') { error = 'Acme has several repositories, so this pull request needs its repository.'; break }
            result = { ...detail, ...(options.long ? { body: Array.from({length: 40}, (_,i) => `### Verification ${i+1}\n\nPreserve **formatted content**, reading position and selection while scrolling.\n\n- Stable rows keep their identity.\n- The complete description remains reachable.\n\n\`row.id\` survives a refresh.`).join('\n\n') } : {}), pull_request: { ...pr, number: Number(message.params.number) } }; if (options.state) { const rich = stateDetail(options.state, result as PrDetailResult); result = { ...rich, pull_request: { ...rich.pull_request, number: Number(message.params.number) } } } break
          case 'github.pr.page': if (options.paged && message.params.kind === 'timeline') { const second=message.params.cursor==='page-2'; result={files:[],entries:[],page:second?2:1,has_more:!second,...(!second?{next_cursor:'page-2'}:{}),timeline:Array.from({length:30},(_,i)=>({id:`paged-${(second?30:0)+i}`,kind:'comment',created_at:now,author:'reviewer',body:`### Timeline item ${(second?30:0)+i+1}\n\nPreserve this later-page reading anchor.\n\n- Keep the selected history.\n- Rehydrate before restoring.`}))}; break }
            if (message.params.kind === 'timeline') { result = timelinePage(now, typeof message.params.cursor === 'string' ? message.params.cursor : undefined, options.long, options.images); break }
            result = { files: message.params.kind === 'files' ? (options.syntax ? syntaxFiles : options.wrap ? wrapFiles : options.changes ? Array.from({ length: Math.max(0, Math.min(30, 65 - (((Number(message.params.page) || 1) - 1) * 30))) }, (_, i) => changedFile(((Number(message.params.page) || 1) - 1) * 30 + i)) : files) : [], entries: message.params.kind === 'files' ? [] : entries, page: message.params.page ?? 1, has_more: (Number(message.params.page) || 1) < 3 }; break
          // ADE-97: fake GitHub Actions. Writes are only recorded in `actions`.
          case 'github.actions.runs': {
            const status = message.params.status as string | undefined
            const runs = actionRunList.filter(r => !status || (status === 'in_progress' ? r.status !== 'completed' : r.conclusion === status)).filter(r => !message.params.workflow || String(r.workflow_id) === message.params.workflow).filter(r => !message.params.branch || r.head_branch === message.params.branch)
            result = { runs, total_count: runs.length, page: 1, has_more: false, viewer: 'ana', ...(message.params.pulls ? { pulls: ACTION_PULLS } : {}) }; break
          }
          case 'github.actions.run': result = options.bitbucket ? bitbucketPipeline(Number(message.params.run_id) || 42) : pipeline ?? actionRun(actionRunList, Number(message.params.run_id), message.params.attempt ? Number(message.params.attempt) : undefined); break
          case 'github.actions.log': { const offset = Math.min(Number(message.params.offset) || 0, ACTION_LOG.length); const limit = Number(message.params.limit) || 500; result = { available: true, lines: message.params.excerpt ? ACTION_LOG.slice(-40) : ACTION_LOG.slice(offset, offset + limit), offset: message.params.excerpt ? ACTION_LOG.length - 40 : offset, total_lines: ACTION_LOG.length, error_lines: [ACTION_LOG.length - 1] }; break }
          case 'github.actions.workflows': if (pipeline) { result = { workflows: [{ id: 0, name: options.bitbucket ? 'Bitbucket Pipelines' : 'GitLab CI', path: options.bitbucket ? 'bitbucket-pipelines.yml' : '.gitlab-ci.yml', state: 'active' }], default_branch: 'main' }; break }
            result = { workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }, { id: 2, name: 'GPUIX platforms', path: '.github/workflows/gpuix-platforms.yml', state: 'active' }, { id: 3, name: 'Release', path: '.github/workflows/release.yml', state: 'active' }, { id: 4, name: 'Dist cache', path: '.github/workflows/dist-cache.yml', state: 'active' }], default_branch: 'main' }; break
          case 'github.actions.workflow': result = pipeline ? { dispatchable: true, inputs: [] } : message.params.workflow === '2' ? { dispatchable: true, inputs: [{ name: 'checks', description: 'All, or a comma-separated list of checks', required: true, default: 'all', kind: 'string' }, { name: 'platform', kind: 'choice', options: ['all', 'windows', 'linux'], default: 'all' }, { name: 'verbose', kind: 'boolean', default: 'false' }] } : { dispatchable: false, inputs: [] }; break
          case 'github.actions.action': case 'github.actions.dispatch': actions.push({ method: message.method, ...message.params }); result = options.bitbucket && message.method === 'github.actions.action' ? { run_id: 43 } : {}; break
          case 'git.branches': result = { current: 'fix/reading-position', branches: [] }; break
          // #217: fake issues. A thread started from one is only recorded in `params`.
          case 'github.issue.list': result = issueList(now, message.params); break
          case 'github.issue.detail': result = issueDetail(now, Number(message.params.number)); break
          // A comment posted from the box; "#signed-out" in it fails like a signed-out gh. Answered after 600 ms (below).
          case 'github.issue.comment':
            if (String(message.params.body).includes('#signed-out')) { error = GH_PROBLEMS.auth.message; errorData = GH_PROBLEMS.auth.data; break }
            result = { id: `IC_posted_${params.filter(p => p.method === 'github.issue.comment').length}`, author: 'efrizalde', body: String(message.params.body), created_at: new Date().toISOString(), url: `https://github.com/acme/api/issues/${message.params.number}#issuecomment-9` }
            break
          case 'threads.create': result = { ...thread, id: 'issue-thread', title: String(message.params.title ?? 'New thread') }; break
          case 'threads.send': result = {}; break
          default: if (message.method !== 'ping') error = `Fixture rejects ${message.method}`
        }
        const response=JSON.stringify(error ? { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error, ...(errorData ? { data: errorData } : {}) } } : { jsonrpc: '2.0', id: message.id, result })
        if(options.slowFiles && message.method==='github.pr.page' && message.params.kind==='files' && Number(message.params.page)>1)setTimeout(()=>{try{ws.send(response)}catch{}},300)
        else if (message.method === 'github.issue.comment') setTimeout(() => { try { ws.send(response) } catch {} }, 600)
        else ws.send(response)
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
    stream: (delta: string) => emit({kind:'assistant_text_delta',message_id:'stream-message-'+turn,origin:{kind:'root'},delta}),
    startStream: () => {
      turn++
      emit({kind:'turn_started',message_id:'stream-user-'+turn,message:{parts:[{type:'text',text:'Keep reading the pull request while I stream.'}]}})
    },
    finishStream: (text: string, duration_ms: number) => {
      const message_id = 'stream-message-'+turn
      emit({kind:'assistant_message_completed',message_id,origin:{kind:'root'},text,thinking:null})
      emit({kind:'turn_completed',stop_reason:'completed',duration_ms,terminal_message_id:message_id})
    },
    calls, params, actions, fail: (value:boolean)=>{failAction=value}, empty:(value:boolean)=>{empty=value},
    problem: (kind: typeof problem) => { problem = kind },
    threadId: thread.id,
    workers: workerIds,
    emitEvent,
    liveStats: () => ({ ...liveStats }),
    resetLiveStats: () => { liveStats.emitted = liveStats.notifications = liveStats.deliveries = liveStats.grouped = liveStats.sendFailures = liveStats.droppedNoSubscriber = 0 },
    subscriptions: () => options.liveRouting
      ? [...routedSubs.entries()].map(([id, sub]) => ({ id, threadId: sub.threadId, includeToolOutput: sub.includeToolOutput, sharedLiveToolOutputDeltas: sub.shared }))
      : [...subscribers.keys()].map(id => ({ id, threadId: undefined, includeToolOutput: undefined, sharedLiveToolOutputDeltas: undefined })),
    close: () => {
      subscribers.clear()
      routedSubs.clear()
      server.stop(true)
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
      // Call after closing the app so its deferred preferences cannot recreate files.
      for (const { file, before } of artifacts) {
        if (before) writeFileSync(file, before)
        else if (existsSync(file)) unlinkSync(file)
      }
    },
  }
}

// ---- ADE-97 Actions fixtures ----

export const ACTION_LOG = [
  '##[group]Run cargo test --workspace', 'cargo test --workspace', '##[endgroup]',
  ...Array.from({ length: 1200 }, (_, i) => `test orchestrator::tests::case_${i} ... \u001b[32mok\u001b[0m`),
  'failures:', '', '---- plugins::tests::fake_installers stdout ----', "thread 'plugins::tests::fake_installers' panicked at crates/koko-daemon/src/plugins/tests.rs:286:9:", 'assertion `left == right` failed', '',
  'test result: \u001b[31mFAILED\u001b[0m. 1175 passed; 1 failed; 6 ignored', '\u001b[1m\u001b[91merror\u001b[0m: test failed, to rerun pass `-p koko-daemon --lib`', '##[error]Process completed with exit code 101.',
]

// ---- ADE-85 list and Timeline fixtures (kept apart from the action fixture above) ----

export const READINESS_REPOS = ['core', 'tele', 'landing']
const TIMELINE_COUNTS = { comments: 2, reviews: 2, commits: 5 }
const ago = (now: string, minutes: number) => new Date(Date.parse(now) - minutes * 60_000).toISOString()

/** Open pull requests in every readiness group across the three repositories, plus a merged and a closed one. */
export function readinessPulls(now: string, state: string): PullRequest[] {
  const base: PullRequest = { number: 1, title: '', url: 'https://example.com/pull/1', state: 'OPEN', head: 'feature', base: 'main', is_draft: false, author: 'efrizalde', updated_at: now, created_at: now, additions: 12, deletions: 4, review_decision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', merge_state_status: 'BLOCKED' }
  const open: PullRequest[] = [
    { ...base, repo: 'tele', number: 1190, title: 'fix(make-good): unpaid-link guard, creator notice, orphan Bunny cleanup (Grilling batch)', additions: 706, deletions: 8, checks_summary: { total: 9, passed: 4, failed: 2, pending: 0, skipped: 3 }, updated_at: ago(now, 4) },
    { ...base, repo: 'core', number: 2620, title: 'HOLD: Help docs for the public Rewards release (reward credits)', additions: 153, deletions: 30, review_decision: 'CHANGES_REQUESTED', updated_at: ago(now, 9) },
    { ...base, repo: 'tele', number: 1179, title: 'chore(deps): bump stripe from 20.4.1 to 23.0.0', additions: 7, deletions: 7, mergeable: 'CONFLICTING', merge_state_status: 'DIRTY', updated_at: ago(now, 15) },
    { ...base, repo: 'core', number: 2860, title: 'development -> staging', additions: 232, deletions: 53, checks_summary: { total: 12, passed: 1, failed: 0, pending: 6, skipped: 5 }, updated_at: ago(now, 20) },
    { ...base, repo: 'tele', number: 1182, title: 'chore(deps): bump @sentry/node from 10.66.0 to 11.8.0', additions: 564, deletions: 318, updated_at: ago(now, 31) },
    { ...base, repo: 'tele', number: 1181, title: 'chore(deps): bump ioredis from 5.10.1 to 6.0.0', additions: 48, deletions: 21, updated_at: ago(now, 40) },
    { ...base, repo: 'tele', number: 1178, title: 'chore(deps): bump the npm-minor-and-patch group with 5 updates', additions: 110, deletions: 162, review_decision: 'APPROVED', merge_state_status: 'CLEAN', updated_at: ago(now, 55) },
    { ...base, repo: 'landing', number: 412, title: 'chore(ci): bump actions/checkout from 4 to 5', additions: 6, deletions: 6, review_decision: '', merge_state_status: 'CLEAN', updated_at: ago(now, 70) },
    { ...base, repo: 'core', number: 2633, title: 'feat(rewards): credit ledger view for creators', additions: 412, deletions: 37, is_draft: true, merge_state_status: 'DRAFT', updated_at: ago(now, 90) },
  ]
  if (state === 'merged') return [{ ...base, repo: 'core', number: 2801, title: 'Release 2026-10-27', state: 'MERGED', additions: 88, deletions: 12, updated_at: ago(now, 600) }]
  if (state === 'closed') return [{ ...base, repo: 'tele', number: 1101, title: 'Try the new queue', state: 'CLOSED', additions: 3, deletions: 3, updated_at: ago(now, 900) }]
  return open
}

/** The history of #2860: two timeline pages (30 events would be a full page; the fixture keeps them short). */
export function timelinePage(now: string, cursor: string | undefined, long = false, images = false): { files: []; entries: []; page: number; has_more: boolean; timeline: PrTimelineEvent[]; next_cursor?: string } {
  const e = (id: string, minutes: number, over: Partial<PrTimelineEvent> & Pick<PrTimelineEvent, 'kind'>): PrTimelineEvent => ({ id, created_at: ago(now, minutes), author: 'efrizalde', ...over })
  const first: PrTimelineEvent[] = [
    e('c1', 120, { kind: 'commit', sha: 'a1f3c2e9d0b1', body: 'IG review: neutral content wording (#2858)' }),
    e('c2', 119, { kind: 'commit', sha: '7be019d44a10', body: 'docs(specs): PL-01..04 rows after the launch_config drop (#2856)' }),
    e('c3', 118, { kind: 'commit', sha: '5a38d8b0c2e7', body: "Merge branch 'main' into development" }),
    e('r1', 60, { kind: 'review', author: 'kevin', state: 'CHANGES_REQUESTED', body: 'The migration inserts the row, but nothing rolls it back on staging. Add a down step or say why it is safe.', inline_count: 2, inline_comments: [{ path: 'supabase/migrations/20261028024038_legal_versions_privacy_ig_content_wording.sql', line: 12, body: 'Needs `on conflict do nothing`: staging already has the 10e row.', url: 'https://example.com/c/1' }, { path: 'src/lib/legalVersions.ts', body: 'Outdated: this export moved.', url: 'https://example.com/c/2' }] }),
    e('m1', 40, { kind: 'comment', body: 'Rollback is the soft delete on `legal_versions`; added a note and the conflict guard.\n\n```sql\nupdate legal_versions set deleted_at = now() where slug = $1;\n```' }),
  ]
  const second: PrTimelineEvent[] = [
    e('f1', 12, { kind: 'force_push', sha: 'e9e5375a1b22', before_sha: '5a38d8b0c2e7' }),
    e('q1', 8, { kind: 'review_requested', target: 'kevin' }),
    e('c4', 7, { kind: 'commit', sha: 'e9e5375a1b22', body: 'Guard the insert and note the rollback' }),
    e('r2', 5, { kind: 'review', author: 'kevin', state: 'APPROVED', body: '' }),
    e('x1', 2, { kind: 'comment', author: 'github-actions', author_is_bot: true, body: 'Preview deployed.' }),
    ...(images ? [e('i1', 1, { kind: 'comment', author: 'kevin', body: 'Staging after the fix:\n\n<img width="420" alt="Staging" src="https://github.com/user-attachments/assets/2f0c6a1e-1111-4a5b-9c3d-000000000108" />' })] : []),
  ]
  // Scroll runs read a full page of long comments (the first one, `r1`, is selectable like the old first entry).
  if (long) return { files: [], entries: [], page: 1, has_more: false, timeline: Array.from({ length: 30 }, (_, i) => e(i === 0 ? 'r1' : `l${i}`, 300 - i, { kind: i === 0 ? 'review' : 'comment', author: i % 2 ? 'teammate' : 'reviewer', state: 'COMMENTED', body: `### Finding ${i + 1}\n\nKeep this row stable while streaming.\n\n\`row.id\` should survive a refresh.\n\n- Preserve focus\n- Preserve selection\n- Preserve reading position` })) }
  return cursor === 'page-2' ? { files: [], entries: [], page: 2, has_more: false, timeline: second } : { files: [], entries: [], page: 1, has_more: true, next_cursor: 'page-2', timeline: first }
}

/** #297 §6: three turns with pull request cards; the last pushed one and opened another, whose card can't load because gh is missing. */
function prCardTranscript(now: string) {
  const turn = (n: number, ask: string, answer: string, links: [number, 'created' | 'pushed'][]) => {
    const turnId = `pr-turn-${n}`, seq = n * 10
    return [
      { role: 'user', id: `pr-u${n}`, turn_id: turnId, seq, at: now, message: { parts: [{ type: 'text', text: ask }] } },
      { role: 'assistant', id: `pr-a${n}`, turn_id: turnId, seq: seq + 1, at: now, origin: { kind: 'root' }, text: answer, thinking: null, complete: true },
      { role: 'turn_summary', turn_id: turnId, seq: seq + 2, at: now, stop_reason: 'completed', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 42000 },
      ...links.map(([number, reason], i) => ({ role: 'pull_request_linked', turn_id: turnId, seq: seq + 3 + i, at: now, link: { owner: 'acme', repo: 'app', number, url: `https://github.com/acme/app/pull/${number}`, reason } })),
    ]
  }
  return [
    ...turn(1, 'Open a pull request for the reading-position fix, then push the review fixes.', 'Opened **#108** and pushed the review fixes.', [[108, 'created'], [109, 'pushed']]),
    ...turn(2, 'Push the streaming change, and open one for the docs.', 'Pushed `feat/stream-pace` and opened **#111** for the docs.', [[110, 'pushed'], [111, 'created']]),
    ...turn(3, 'Open drafts for the follow-ups and push the cache fix.', 'Opened the follow-ups and pushed the cache fix.', [[112, 'created'], [113, 'pushed'], [114, 'pushed'], [115, 'created'], [116, 'pushed']]),
  ]
}

function prCardDetail(base: PrDetailResult, number: number): PrDetailResult | null {
  const pr = base.pull_request
  const checks = (failed: number, total: number) => Array.from({ length: total }, (_, i) => ({ name: `Check ${i + 1}`, status: 'COMPLETED', conclusion: i < failed ? 'FAILURE' : 'SUCCESS', url: '' }))
  const viewer: PrDetailResult['viewer'] = { can_merge: true, can_merge_as_admin: false, can_update_branch: true, can_enable_auto_merge: true, can_disable_auto_merge: false, can_mark_ready: true, can_rename: true, merge_methods: ['squash', 'merge', 'rebase'] }
  switch (number) {
    case 108: return { ...base, checks: checks(0, 6), viewer, merge_state_status: 'CLEAN', pull_request: { ...pr, number, title: 'Preserve reading position while streaming', review_decision: 'APPROVED', merge_state_status: 'CLEAN', checks_summary: { total: 6, passed: 6, failed: 0, pending: 0, skipped: 0 } } }
    case 109: return { ...base, checks: checks(0, 6), viewer, merge_state_status: 'UNKNOWN', merged_at: pr.updated_at, merged_by: 'teammate', pull_request: { ...pr, number, title: 'Address review on the reading-position fix', head: 'fix/reading-review', additions: 18, deletions: 6, state: 'MERGED', review_decision: 'APPROVED', checks_summary: { total: 6, passed: 6, failed: 0, pending: 0, skipped: 0 } } }
    case 110: return { ...base, checks: checks(2, 9), viewer, merge_state_status: 'BLOCKED', pull_request: { ...pr, number, title: 'Pace streamed text evenly on slow machines', head: 'feat/stream-pace', additions: 132, deletions: 57, review_decision: 'REVIEW_REQUIRED', merge_state_status: 'BLOCKED', checks_summary: { total: 9, passed: 7, failed: 2, pending: 0, skipped: 0 } } }
    case 112: return { ...base, checks: [], viewer, merge_state_status: 'DRAFT', pull_request: { ...pr, number, title: 'Sketch the transcript search index', state: 'OPEN', is_draft: true, head: 'draft/search-index', additions: 412, deletions: 0, review_decision: undefined, merge_state_status: 'DRAFT', checks_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } } }
    case 113: return { ...base, checks: checks(0, 4), viewer, merge_state_status: 'BLOCKED', pull_request: { ...pr, number, title: 'Cache highlighted code per theme', head: 'perf/highlight-cache', additions: 96, deletions: 41, review_decision: 'CHANGES_REQUESTED', merge_state_status: 'BLOCKED', checks_summary: { total: 7, passed: 4, failed: 0, pending: 3, skipped: 0 } } }
    case 114: return { ...base, checks: [], viewer, merge_state_status: 'UNKNOWN', pull_request: { ...pr, number, title: 'Try a second reading-position heuristic', state: 'CLOSED', head: 'spike/reading-heuristic', additions: 58, deletions: 12, review_decision: undefined, checks_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } } }
    case 115: return { ...base, checks: [], viewer, merge_state_status: 'BLOCKED', pull_request: { ...pr, number, title: 'Document the streaming pace settings', head: 'docs/stream-pace', additions: 34, deletions: 3, review_decision: 'REVIEW_REQUIRED', merge_state_status: 'BLOCKED', checks_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } } }
    case 116: return { ...base, checks: checks(0, 5), viewer, merge_state_status: 'DIRTY', pull_request: { ...pr, number, title: 'Move the composer tray into the dock', head: 'ui/composer-tray', additions: 188, deletions: 92, mergeable: 'CONFLICTING', review_decision: 'APPROVED', merge_state_status: 'DIRTY', checks_summary: { total: 5, passed: 5, failed: 0, pending: 0, skipped: 0 } } }
    default: return null
  }
}
