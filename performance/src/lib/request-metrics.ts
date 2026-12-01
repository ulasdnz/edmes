import { AsyncLocalStorage } from 'node:async_hooks'
import { monitorEventLoopDelay } from 'node:perf_hooks'

export interface RequestMetrics {
  downstreamCalls: Record<string, number>
  // The slowest call to each service, in ms, from its start to its answer read or its failure
  downstreamMaxMs: Record<string, number>
  cacheHits: number
  cacheMisses: number
  passes: number
  sections: Record<string, number>
  // The longest the event loop was held while the request ran, in ms, whatever held it
  eventLoopDelayMaxMs: number
}

export type DownstreamTarget = 'production' | 'work-center' | 'telemetry' | 'user'

const storage = new AsyncLocalStorage<RequestMetrics>()

// perf_hooks samples the loop's delay this often, in ms (its default)
const DELAY_RESOLUTION_MS = 10

export async function withRequestMetrics<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; metrics: RequestMetrics }> {
  const metrics: RequestMetrics = {
    downstreamCalls: {},
    downstreamMaxMs: {},
    cacheHits: 0,
    cacheMisses: 0,
    passes: 0,
    sections: {},
    eventLoopDelayMaxMs: 0,
  }
  const delay = monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS })
  delay.enable()
  let result: T
  try {
    result = await storage.run(metrics, fn)
  } finally {
    delay.disable()
    metrics.eventLoopDelayMaxMs = Math.round(delay.max / 1e6)
  }
  return { result, metrics }
}

export const currentMetrics = (): RequestMetrics | undefined => storage.getStore()

// Counts one call to the target; the function it returns ends the call, and the slowest call of
// each target is kept
export function countDownstreamCall(target: DownstreamTarget): () => void {
  const metrics = storage.getStore()
  if (!metrics) return () => {}
  metrics.downstreamCalls[target] = (metrics.downstreamCalls[target] ?? 0) + 1
  const started = performance.now()
  return () => {
    const ms = Math.round(performance.now() - started)
    if (ms > (metrics.downstreamMaxMs[target] ?? -1)) metrics.downstreamMaxMs[target] = ms
  }
}

export function countCache(hit: boolean): void {
  const metrics = storage.getStore()
  if (!metrics) return
  if (hit) metrics.cacheHits++
  else metrics.cacheMisses++
}

export function countPass(n: number): void {
  const metrics = storage.getStore()
  if (metrics) metrics.passes += n
}

// The duration is recorded in milliseconds, also when fn throws; a section timed twice adds up
export async function timeSection<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const metrics = storage.getStore()
  const started = performance.now()
  try {
    return await fn()
  } finally {
    if (metrics)
      metrics.sections[name] = (metrics.sections[name] ?? 0) + performance.now() - started
  }
}
