import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, describe, expect, inject, it } from 'vitest'
import { type Api, eventually, loginAsAdmin } from '../support/api.js'
import { type LogLine, readPerformanceLog } from '../support/perf-log.js'
import { oeeOf, type SeededFloor, seedFloor } from '../support/seed-floor.js'

// What serving the Live floor costs before the monitoring API exists: every figure a tile shows is
// one request of its own. The numbers go to baseline.json in the run's log folder, and
// docs/performance/monitoring-baseline.md. The test checks that they are present, not their size.

const FLOOR_SIZES = [10, 50, 400]
// A browser keeps at most this many connections to one host
const BROWSER_CONNECTIONS = 6

type Downstream = Record<string, number>
type Measured = {
  durationMs: number
  downstreamCalls: Downstream
  cacheHits: number
  cacheMisses: number
}

const baseline: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'baseline.json'),
    `${JSON.stringify(baseline, null, 2)}\n`,
  )
})

function sumDownstream(lines: LogLine[]): Downstream {
  const total: Downstream = {}
  for (const line of lines) {
    for (const [target, count] of Object.entries(line.downstreamCalls as Downstream)) {
      total[target] = (total[target] ?? 0) + count
    }
  }
  return total
}

const sum = (lines: LogLine[], field: string) =>
  lines.reduce((total, line) => total + (line[field] as number), 0)

// The performance service logs `oee.read` once a request is answered, a moment after the client has
// its response
async function oeeReads(since: Date, count: number) {
  return eventually(
    () => readPerformanceLog('oee.read', since),
    lines => lines.length >= count,
  )
}

async function measureOee(api: Api, floor: SeededFloor, workCenterId: string): Promise<Measured> {
  const since = new Date()
  const started = performance.now()
  await oeeOf(api, workCenterId, floor.from, floor.to)
  const durationMs = Math.round(performance.now() - started)
  const lines = await oeeReads(since, 1)
  return {
    durationMs,
    downstreamCalls: sumDownstream(lines),
    cacheHits: sum(lines, 'cacheHits'),
    cacheMisses: sum(lines, 'cacheMisses'),
  }
}

// One refresh of the Live floor as the client does it today: for each tile five requests, with the
// browser's connection limit
async function refreshFloor(api: Api, floor: SeededFloor) {
  const window = new URLSearchParams({
    from: floor.from.toISOString(),
    to: floor.to.toISOString(),
  })
  const requests = floor.workCenters.flatMap(({ id }) => [
    () => api.get('performance', `/api/v1/oee?workCenterId=${id}&${window}`),
    () => api.get('performance', `/api/v1/unplanned-stops?workCenterId=${id}&state=open`),
    () => api.get('performance', `/api/v1/planned-stops?workCenterId=${id}&status=active`),
    () => api.get('production', `/api/v1/job-orders?workCenterIds=${id}&runtimeState=running`),
    () => api.get('work-center', `/api/v1/work-centers/${id}/operators`),
  ])

  const since = new Date()
  const started = performance.now()
  let next = 0
  let failed = 0
  await Promise.all(
    Array.from({ length: BROWSER_CONNECTIONS }, async () => {
      while (next < requests.length) {
        const request = requests[next++]
        await request().catch(() => {
          failed++
        })
      }
    }),
  )
  const durationMs = Math.round(performance.now() - started)
  const lines = await oeeReads(since, floor.workCenters.length - failed)
  return {
    tiles: floor.workCenters.length,
    requests: requests.length,
    failedRequests: failed,
    durationMs,
    downstreamCalls: sumDownstream(lines),
    cacheHits: sum(lines, 'cacheHits'),
    cacheMisses: sum(lines, 'cacheMisses'),
  }
}

describe('Monitoring baseline: the cost of serving the Live floor today', () => {
  it.each(FLOOR_SIZES)(
    'records the downstream calls and the duration at %i work centers',
    async workCenters => {
      const { api } = await loginAsAdmin()
      const floor = await seedFloor(api, { workCenters })

      const physical = await measureOee(api, floor, floor.workCenters[0].id)
      const virtual = await measureOee(api, floor, floor.virtualWorkCenterId)
      const liveFloor = await refreshFloor(api, floor)

      baseline[String(workCenters)] = { physical, virtual, liveFloor }
      for (const measured of [physical, virtual, liveFloor]) {
        expect(measured.durationMs).toBeGreaterThan(0)
        expect(measured.downstreamCalls).toBeTypeOf('object')
        expect(measured.cacheHits).toBeTypeOf('number')
        expect(measured.cacheMisses).toBeTypeOf('number')
      }
      expect(liveFloor.requests).toBe(workCenters * 5)
    },
    30 * 60_000,
  )
})
