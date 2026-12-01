import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import {
  countCache,
  countDownstreamCall,
  countPass,
  currentMetrics,
  timeSection,
  withRequestMetrics,
} from './request-metrics.js'

describe('withRequestMetrics', () => {
  it('counts downstream calls under their target and returns the function result', async () => {
    const { result, metrics } = await withRequestMetrics(async () => {
      countDownstreamCall('production')
      await sleep(1)
      countDownstreamCall('production')
      countDownstreamCall('production')
      countDownstreamCall('telemetry')
      return 'done'
    })

    expect(result).toBe('done')
    expect(metrics.downstreamCalls).toEqual({ production: 3, telemetry: 1 })
  })

  it('counts cache hits and misses and the passes', async () => {
    const { metrics } = await withRequestMetrics(async () => {
      countCache(true)
      countCache(true)
      countCache(false)
      countPass(10)
    })

    expect(metrics).toMatchObject({ cacheHits: 2, cacheMisses: 1, passes: 10 })
  })

  it('records a section duration and returns the section result', async () => {
    const { result, metrics } = await withRequestMetrics(() =>
      timeSection('oee', async () => {
        await sleep(20)
        return 42
      }),
    )

    expect(result).toBe(42)
    expect(metrics.sections.oee).toBeGreaterThanOrEqual(15)
  })

  it('keeps two concurrent runs apart across awaits', async () => {
    const run = (calls: number) =>
      withRequestMetrics(async () => {
        for (let i = 0; i < calls; i++) {
          countDownstreamCall('production')
          await sleep(2)
        }
      })

    const [a, b] = await Promise.all([run(2), run(5)])

    expect(a.metrics.downstreamCalls.production).toBe(2)
    expect(b.metrics.downstreamCalls.production).toBe(5)
  })

  it('does nothing outside a run and does not throw', async () => {
    expect(() => {
      countDownstreamCall('user')
      countCache(true)
      countPass(1)
    }).not.toThrow()
    expect(await timeSection('x', async () => 'kept')).toBe('kept')
    expect(currentMetrics()).toBeUndefined()
  })

  it('exposes the running metrics inside a run', async () => {
    await withRequestMetrics(async () => {
      countPass(3)
      expect(currentMetrics()?.passes).toBe(3)
    })
  })

  it('keeps the slowest call of each target, from its count to its done', async () => {
    const { metrics } = await withRequestMetrics(async () => {
      const fast = countDownstreamCall('production')
      await sleep(5)
      fast()
      const slow = countDownstreamCall('production')
      await sleep(60)
      slow()
      const other = countDownstreamCall('telemetry')
      await sleep(20)
      other()
    })

    expect(metrics.downstreamMaxMs.production).toBeGreaterThanOrEqual(55)
    expect(metrics.downstreamMaxMs.production).toBeLessThan(1000)
    expect(metrics.downstreamMaxMs.telemetry).toBeGreaterThanOrEqual(15)
    expect(metrics.downstreamMaxMs.telemetry).toBeLessThan(metrics.downstreamMaxMs.production)
  })

  it('records the longest the event loop was held while the run lasted', async () => {
    const { metrics } = await withRequestMetrics(async () => {
      await sleep(30)
      // Holds the loop for 300 ms, as a synchronous computation does
      const until = performance.now() + 300
      while (performance.now() < until) {}
      await sleep(30)
    })
    const idle = await withRequestMetrics(() => sleep(100))

    expect(metrics.eventLoopDelayMaxMs).toBeGreaterThanOrEqual(250)
    expect(idle.metrics.eventLoopDelayMaxMs).toBeLessThan(250)
  })
})
