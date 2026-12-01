import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, inject, it } from 'vitest'
import { type Api, loginAsAdmin } from '../support/api.js'
import {
  type Chart,
  chartOf,
  dropPasses,
  EVERY_PERMISSION,
  expectOnlyChunksAdded,
  freshWindow,
  LIVE_FLOOR,
  loadOverview,
  measure,
  passesOf,
  passMemory,
  type Read,
  type Send,
  summary,
  workCentersOf,
} from '../support/monitoring.js'
import { oeeOf } from '../support/seed-floor.js'
import { seedHistory } from '../support/seed-history.js'
import { createRestrictedUser } from '../support/users.js'

// The monitoring API measured as it runs in a plant (final review I2): the services the requests
// reach run as containers under their docker-compose.yml limits (vitest.measure.config.ts), over a
// plant of 460 work centers with 30 days of history (seed-history.ts). Each request's figures come
// from its own monitoring.read or oee.read line: its duration, calls, passes, the longest the event
// loop was held and each service's slowest call. The numbers go to monitoring-measure.json in the
// run's log folder, and to docs/performance/monitoring-baseline.md "After, under compose limits".

// The plant of the earlier measurement, which seeded 10, 50 and 400 work centers in turn.
// MEASURE_PLANT measures another plant size; the floors measured are those that fit in it.
const PLANT = Number(process.env.MEASURE_PLANT ?? 460)
const FLOOR_SIZES = [10, 50, 400].filter(size => size <= PLANT)
const LARGEST = FLOOR_SIZES[FLOOR_SIZES.length - 1] as number
const RANGES = ['currentShift', 'today', 'last7Days', 'last30Days']
const DAY = 24 * 60 * 60_000

const results: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'monitoring-measure.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
})

const run = promisify(execFile)

// The performance container's memory: its node process's RSS and peak RSS, and its cgroup's
async function performanceMemory() {
  const id = inject('containerIds').performance
  if (!id) throw new Error('performance does not run in a container')
  const { stdout } = await run('docker', [
    'exec',
    id,
    'sh',
    '-c',
    'for p in $(pidof node); do grep -E "^Vm(RSS|HWM):" /proc/$p/status; done; echo "cgroup_peak $(cat /sys/fs/cgroup/memory.peak)"; echo "cgroup_current $(cat /sys/fs/cgroup/memory.current)"',
  ])
  const field = (name: string) => Number(new RegExp(`^${name}:?\\s+(\\d+)`, 'm').exec(stdout)?.[1])
  // The heap limit Node gives a process in this container
  const limit = await run('docker', [
    'exec',
    id,
    'node',
    '-e',
    'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit))',
  ])
  return {
    heapLimitBytes: Number(limit.stdout),
    rssBytes: field('VmRSS') * 1024,
    peakRssBytes: field('VmHWM') * 1024,
    cgroupPeakBytes: field('cgroup_peak'),
    cgroupCurrentBytes: field('cgroup_current'),
  }
}

// The first request, which fills the five-minute caches, then a cold one with every pass dropped and
// a warm one. The warm one shares the cold one's 30 s window only when the cold one left room, so
// its passes are recorded, not asserted.
async function firstColdWarm<T>(send: Send<T>, event = 'monitoring.read') {
  const first = await measure(send, event)
  await freshWindow(25_000)
  await dropPasses()
  const cold = await measure(send, event)
  const warm = await measure(send, event)
  return { first, cold, warm }
}

const figures = (reads: Awaited<ReturnType<typeof firstColdWarm>>) => ({
  first: summary(reads.first),
  cold: summary(reads.cold),
  warm: summary(reads.warm),
})

describe('Monitoring API under compose limits, over 30 days of history', () => {
  it(
    `measures the Live floor at ${FLOOR_SIZES.join(', ')}, the Overview, the chart's ranges and GET /oee in a plant of ${PLANT}`,
    async () => {
      const { api: admin } = await loginAsAdmin()
      const history = await seedHistory(admin, PLANT)
      results.seed = {
        now: history.now.toISOString(),
        shiftStart: history.shiftStart.toISOString(),
        counts: history.counts,
        durationsMs: history.durationsMs,
      }
      const ids = history.workCenters.map(wc => wc.id)
      const users = new Map(
        await Promise.all(
          FLOOR_SIZES.map(
            async size =>
              [
                size,
                await createRestrictedUser(admin, EVERY_PERMISSION, ids.slice(0, size)),
              ] as const,
          ),
        ),
      )

      // The Live floor: one request for every tile, the user's work centers by default
      const liveFloor: Record<string, unknown> = {}
      const coldLines = new Map<number, Read>()
      for (const size of FLOOR_SIZES) {
        const reads = await firstColdWarm(
          workCentersOf(users.get(size) as Api, `include=${LIVE_FLOOR}`),
        )
        expect(reads.cold.value).toHaveLength(size)
        for (const row of reads.cold.value) expect(row.errors).toEqual([])
        expect(reads.cold.line.passes).toBe(size)
        coldLines.set(size, reads.cold.line)
        liveFloor[size] = figures(reads)
      }
      results.liveFloor = liveFloor
      // Only the internal batches' chunks are added as the floor grows
      for (let i = 1; i < FLOOR_SIZES.length; i++) {
        expectOnlyChunksAdded(
          coldLines.get(FLOOR_SIZES[i - 1] as number) as Read,
          coldLines.get(FLOOR_SIZES[i] as number) as Read,
        )
      }

      // The Overview's four requests at the largest floor
      const largest = users.get(LARGEST) as Api
      const first = await loadOverview(largest)
      await freshWindow(25_000)
      await dropPasses()
      const coldLoad = await loadOverview(largest)
      // Read before the passes' 30 s lifetime ends: what the Overview's cold load stored
      const memory = await passMemory()
      const warm = await loadOverview(largest)
      results.overview = { first, cold: coldLoad, warm, warmPasses: passesOf(warm) }
      results.passMemory = memory

      // The production chart over each range, for the plant
      const production: Record<string, unknown> = {}
      for (const range of RANGES) {
        const reads = await firstColdWarm(chartOf(largest, range))
        expect((reads.cold.value as Chart & { errors: unknown[] }).errors).toEqual([])
        expect(reads.cold.value.series.length).toBeGreaterThan(0)
        production[range] = figures(reads)
      }
      results.production = production

      // GET /oee over the past day: the three shifts before the current one
      const from = new Date(history.shiftStart.getTime() - DAY)
      const to = history.shiftStart
      const oee = (workCenterId: string) =>
        firstColdWarm(
          headers => oeeOf(admin.with(headers ?? {}), workCenterId, from, to),
          'oee.read',
        )
      results.oee = {
        from: from.toISOString(),
        to: to.toISOString(),
        physical: figures(await oee(ids[0] as string)),
        virtual: figures(await oee(history.virtualWorkCenterId)),
      }

      results.performanceMemory = await performanceMemory()
    },
    120 * 60_000,
  )
})
