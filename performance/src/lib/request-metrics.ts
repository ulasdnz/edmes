import { AsyncLocalStorage } from 'node:async_hooks'

export interface RequestMetrics {
  downstreamCalls: Record<string, number>
  cacheHits: number
  cacheMisses: number
  passes: number
  sections: Record<string, number>
}

export type DownstreamTarget = 'production' | 'work-center' | 'telemetry' | 'user'

const storage = new AsyncLocalStorage<RequestMetrics>()

export async function withRequestMetrics<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; metrics: RequestMetrics }> {
  const metrics: RequestMetrics = {
    downstreamCalls: {},
    cacheHits: 0,
    cacheMisses: 0,
    passes: 0,
    sections: {},
  }
  const result = await storage.run(metrics, fn)
  return { result, metrics }
}

export const currentMetrics = (): RequestMetrics | undefined => storage.getStore()

export function countDownstreamCall(target: DownstreamTarget): void {
  const metrics = storage.getStore()
  if (metrics) metrics.downstreamCalls[target] = (metrics.downstreamCalls[target] ?? 0) + 1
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
