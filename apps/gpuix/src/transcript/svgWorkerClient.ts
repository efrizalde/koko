// Shared lazy Bun Worker + LRU SVG file cache client used by Mermaid (`pele`) and MathJax renderers.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export type SvgFileResult = { path: string; width: number; height: number }

export interface SvgWorkerOptions<Req> {
  dirPrefix: string
  workerPath: string
  maxCache: number
  timeoutMs?: number
  buildPayload: (request: Req) => Record<string, unknown>
}

interface PendingJob {
  key: string
  resolve: (value: SvgFileResult | null) => void
  timer: ReturnType<typeof setTimeout>
}

export function createSvgWorkerClient<Req>(options: SvgWorkerOptions<Req>) {
  const dir = path.join(tmpdir(), `${options.dirPrefix}${process.pid}`)
  const cache = new Map<string, SvgFileResult | null>()
  const inflight = new Map<string, Promise<SvgFileResult | null>>()
  const pending = new Map<number, PendingJob>()
  const timeoutMs = options.timeoutMs ?? 8_000
  let worker: Worker | null = null
  let nextId = 0

  const remember = (key: string, value: SvgFileResult | null) => {
    cache.delete(key)
    cache.set(key, value)
    while (cache.size > options.maxCache) {
      const [oldest, entry] = cache.entries().next().value!
      cache.delete(oldest)
      if (entry) try { rmSync(entry.path, { force: true }) } catch { /* Best effort. */ }
    }
  }

  const settleAllFailed = () => {
    for (const job of pending.values()) {
      clearTimeout(job.timer)
      job.resolve(null)
    }
    pending.clear()
  }

  const ensureWorker = (): Worker => {
    if (worker) return worker
    const w = new Worker(options.workerPath)
    w.addEventListener('message', (event: MessageEvent<{ id?: number; ok?: boolean; svg?: string; width?: number; height?: number }>) => {
      const data = event.data
      if (!data || typeof data.id !== 'number') return
      const job = pending.get(data.id)
      if (!job) return
      pending.delete(data.id)
      clearTimeout(job.timer)
      if (!data.ok || !data.svg || !data.width || !data.height) {
        remember(job.key, null)
        job.resolve(null)
        return
      }
      try {
        mkdirSync(dir, { recursive: true })
        const file = path.join(dir, `${createHash('sha1').update(job.key).digest('hex').slice(0, 16)}.svg`)
        writeFileSync(file, data.svg)
        const result: SvgFileResult = { path: file, width: data.width, height: data.height }
        remember(job.key, result)
        job.resolve(result)
      } catch {
        job.resolve(null)
      }
    })
    w.addEventListener('error', () => {
      if (worker === w) {
        worker = null
        try { w.terminate() } catch { /* Already stopped. */ }
      }
      settleAllFailed()
    })
    worker = w
    return w
  }

  const render = (key: string, request: Req, signal?: AbortSignal): Promise<SvgFileResult | null> => {
    if (signal?.aborted) return Promise.resolve(null)
    if (cache.has(key)) {
      const hit = cache.get(key)!
      cache.delete(key)
      cache.set(key, hit)
      if (hit === null || existsSync(hit.path)) return Promise.resolve(hit)
      cache.delete(key)
    }
    let promise = inflight.get(key)
    if (!promise) {
      promise = new Promise<SvgFileResult | null>((resolve) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          if (pending.delete(id)) resolve(null)
        }, timeoutMs)
        pending.set(id, { key, resolve, timer })
        try {
          ensureWorker().postMessage({ id, ...options.buildPayload(request) })
        } catch {
          pending.delete(id)
          clearTimeout(timer)
          resolve(null)
        }
      }).finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key)
      })
      inflight.set(key, promise)
    }
    if (!signal) return promise
    return new Promise<SvgFileResult | null>((resolve) => {
      if (signal.aborted) { resolve(null); return }
      const onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
      void promise.then((value) => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) resolve(value)
      })
    })
  }

  const release = () => {
    settleAllFailed()
    if (worker) {
      try { worker.terminate() } catch { /* Best effort. */ }
      worker = null
    }
    for (const entry of cache.values()) {
      if (entry) try { rmSync(entry.path, { force: true }) } catch { /* Best effort. */ }
    }
    cache.clear()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Best effort. */ }
  }

  process.on('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Best effort. */ }
  })

  return { render, release }
}
