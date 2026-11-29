import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { Api, eventually, loginAsAdmin } from '../support/api.js'
import { type LogLine, readPerformanceLog } from '../support/perf-log.js'
import { publishSamples } from '../support/plc.js'
import {
  type Created,
  createPressLine,
  createStandard,
  oeeOf,
  type SeededFloor,
  seedFloor,
  startJobOrder,
  strokesIngested,
} from '../support/seed-floor.js'
import { startService, stopService } from '../support/services.js'
import { createRestrictedUser } from '../support/users.js'

// The monitoring API's acceptance (spec section 8) on the real services, on the floors the baseline
// measured: what each request costs and calls, that passes are shared and computed only on demand,
// that one stopped dependency fails only its sections, and who sees what. The numbers go to
// monitoring.json in the run's log folder, and to docs/performance/monitoring-baseline.md "After".

const FLOOR_SIZES = [10, 50, 400]

// Every section's permission (spec 3.1) and the plant figures'
const EVERY_PERMISSION = [
  'accessWebApp',
  'readUnplannedStops',
  'readPlannedStops',
  'readSchedules',
  'readJobOrders',
  'readProductionAdjustments',
  'readOperators',
  'readOee',
  'readEdgeDevices',
  'readPlantMetrics',
]
const EVERY_SECTION = 'state,shift,job,production,stops,operators,oee,oeePrevious,timeline,signal'

// What the screens ask (spec section 6)
const LIVE_FLOOR = 'state,job,production,oee,operators'
const OVERVIEW_URGENCY = 'state,stops'
const OVERVIEW_ROWS = 'job,production,oee,oeePrevious,timeline,operators,signal'
const OVERVIEW_ROW_COUNT = 8

// An internal batch carries at most two items per work center (a work center here binds two tags),
// and the smallest batch holds 200. So a batch over n work centers is one call while 2n fits, and
// at most ceil(2n / 200) calls beyond that.
const ITEMS_PER_WORK_CENTER = 2
const SMALLEST_BATCH = 200

// A live pass ends at now rounded down to the 30 s boundary
const LIVE_WINDOW_MS = 30_000

type Calls = Record<string, number>
type Read = LogLine & {
  endpoint: 'work-centers' | 'plant' | 'production'
  include?: string[]
  workCenters: number
  durationMs: number
  downstreamCalls: Calls
  cacheHits: number
  cacheMisses: number
  passes: number
}
type Row = {
  workCenterId: string
  code: string
  errors: Array<{ section: string; code: string }>
  [section: string]: unknown
}
type Plant = {
  oee: { workCenterCount: number } | null
  states: { total: number } | null
  errors: unknown[]
}
type Chart = { series: Array<{ uom: string | null; totals: { good: number } }> }
type Measured<T> = { value: T; clientMs: number; line: Read }

const results: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'monitoring.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
})

const execFileAsync = promisify(execFile)

async function redisScript(script: string, ...args: string[]) {
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', inject('containerIds').redis, 'redis-cli', 'EVAL', script, '0', ...args],
    { maxBuffer: 64 * 1024 * 1024 },
  )
  return stdout.trim()
}

// The performance service's pass parts (spec section 5's keys, under its prefix)
const PASS_KEYS = 'performance:pass:v1:*'

// Drops every cached pass, as their lifetimes ending would: the next request computes them all
async function dropPasses() {
  await redisScript(
    "for _, key in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('UNLINK', key) end return 0",
    PASS_KEYS,
  )
}

const ISO = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z'
const PASS_KEY = new RegExp(
  `^performance:pass:v1:([0-9a-f]{24}):(\\w+):.*:(${ISO}):(${ISO}):(${ISO}):(\\w+)$`,
)

// What Redis holds for the cached passes, by variant, period and part: the keys, the work centers,
// the memory Redis reports for them and the length of their JSON
async function passMemory() {
  const output = await redisScript(
    "local parts = {} for _, key in ipairs(redis.call('KEYS', ARGV[1])) do parts[#parts + 1] = { key, redis.call('MEMORY', 'USAGE', key), redis.call('STRLEN', key) } end return cjson.encode(parts)",
    PASS_KEYS,
  )
  // cjson writes an empty table as an object
  const parts = output === '{}' ? [] : (JSON.parse(output) as Array<[string, number, number]>)
  const groups = new Map<
    string,
    { keys: number; workCenters: Set<string>; memoryBytes: number; jsonBytes: number }
  >()
  for (const [key, memoryBytes, jsonBytes] of parts) {
    const match = PASS_KEY.exec(key)
    if (!match) throw new Error(`unexpected pass key ${key}`)
    const [, workCenterId, variant, , to, end, part] = match
    const name = `${variant} ${end > to ? 'live' : 'closed'} ${part}`
    const group = groups.get(name) ?? {
      keys: 0,
      workCenters: new Set<string>(),
      memoryBytes: 0,
      jsonBytes: 0,
    }
    group.keys++
    group.workCenters.add(workCenterId)
    group.memoryBytes += memoryBytes
    group.jsonBytes += jsonBytes
    groups.set(name, group)
  }
  return Object.fromEntries(
    [...groups].map(([name, { workCenters, ...sizes }]) => [
      name,
      { ...sizes, workCenters: workCenters.size },
    ]),
  )
}

// Waits for the next 30 s window when less than `needMs` of this one is left, so a cold request
// and the warm one after it share their live passes' `to`
async function freshWindow(needMs = 20_000) {
  const left = LIVE_WINDOW_MS - (Date.now() % LIVE_WINDOW_MS)
  if (left < needMs) await sleep(left + 250)
}

// A request, sent with the headers given: a measurement adds the trace id the service logs it
// under, which tells its log lines from those of a request a millisecond before
type Send<T> = (headers?: Record<string, string>) => Promise<T>

// The request's line of the event. The service writes it before it answers, and its log file can
// lag a moment behind.
async function lineOf(event: string, traceId: string) {
  const [line] = await eventually(
    async () => (await readPerformanceLog(event, new Date(0))).filter(l => l.traceId === traceId),
    lines => lines.length > 0,
  )
  return line as Read
}

async function traced<T>(send: Send<T>) {
  const traceId = randomUUID()
  const started = performance.now()
  const value = await send({ 'x-trace-id': traceId })
  return { value, clientMs: Math.round(performance.now() - started), traceId }
}

async function measure<T>(send: Send<T>, event = 'monitoring.read'): Promise<Measured<T>> {
  const { value, clientMs, traceId } = await traced(send)
  return { value, clientMs, line: await lineOf(event, traceId) }
}

// After a first request filled the five-minute caches (snapshots, shifts, policy), with every pass
// dropped: what the first request after a 30 s boundary costs while someone watches the floor
async function cold<T>(send: Send<T>) {
  await send()
  await dropPasses()
  return measure(send)
}

// The first request, then a cold and a warm one within one 30 s window
async function firstColdWarm<T>(send: Send<T>) {
  const first = await measure(send)
  await freshWindow()
  await dropPasses()
  const coldRead = await measure(send)
  const warm = await measure(send)
  expect(warm.line.passes).toBe(0)
  return { first, cold: coldRead, warm }
}

// One request's figures. With `passKeys`, the pass keys it read, its cache counts are also split:
// Before had no pass cache, so its counts compare with the other keys'. A pass key it missed was
// computed, so the pass misses are the passes.
function summary({ clientMs, line }: { clientMs: number; line: Read }, passKeys?: number) {
  const figures = {
    clientMs,
    durationMs: line.durationMs,
    workCenters: line.workCenters,
    passes: line.passes,
    downstreamCalls: line.downstreamCalls,
    cacheHits: line.cacheHits,
    cacheMisses: line.cacheMisses,
  }
  if (passKeys === undefined) return figures
  const passHits = passKeys - line.passes
  return {
    ...figures,
    passHits,
    passMisses: line.passes,
    otherCacheHits: line.cacheHits - passHits,
    otherCacheMisses: line.cacheMisses - line.passes,
  }
}

// Spec section 8: the calls are the same while every batch fits in one call, and beyond that only
// the batches' extra chunks are added. A call per work center would exceed the bound.
function expectOnlyChunksAdded(smaller: Read, larger: Read) {
  const chunks = Math.ceil((ITEMS_PER_WORK_CENTER * larger.workCenters) / SMALLEST_BATCH)
  if (chunks === 1) {
    expect(larger.downstreamCalls).toEqual(smaller.downstreamCalls)
    return
  }
  const targets = new Set([
    ...Object.keys(smaller.downstreamCalls),
    ...Object.keys(larger.downstreamCalls),
  ])
  for (const target of targets) {
    const before = smaller.downstreamCalls[target] ?? 0
    const after = larger.downstreamCalls[target] ?? 0
    expect(after, target).toBeGreaterThanOrEqual(before)
    expect(after, target).toBeLessThanOrEqual(before * chunks)
  }
}

// GET /oee as the baseline measured it: the first request after seeding, from the shift's start to
// the seeding minute, a period already closed
async function measureOee(api: Api, floor: SeededFloor, workCenterId: string, passKeys: number) {
  const read = await measure(
    headers => oeeOf(api.with(headers ?? {}), workCenterId, floor.from, floor.to),
    'oee.read',
  )
  return summary(read, passKeys)
}

const workCentersOf =
  (user: Api, query: string): Send<Row[]> =>
  headers =>
    user.with(headers ?? {}).get<Row[]>('performance', `/api/v1/monitoring/work-centers?${query}`)
const plantOf =
  (user: Api): Send<Plant> =>
  headers =>
    user.with(headers ?? {}).get<Plant>('performance', '/api/v1/monitoring/plant')
const chartOf =
  (user: Api): Send<Chart> =>
  headers =>
    user
      .with(headers ?? {})
      .get<Chart>('performance', '/api/v1/monitoring/production?range=currentShift')

// The urgency order the client works out (spec section 9, decision 13), most urgent first
function mostUrgent(rows: Row[], now: number, count: number) {
  const rank = (row: Row) => {
    const state = (row.state as { value: string } | null)?.value
    const stops = row.stops as {
      unplanned: { reasonId: string | null } | null
      planned: { plannedEndAt: string } | null
    } | null
    if (state === 'unplanned_stop') return stops?.unplanned?.reasonId ? 1 : 0
    if (state === 'planned_stop') {
      return stops?.planned && Date.parse(stops.planned.plannedEndAt) < now ? 2 : 3
    }
    return state === 'running' ? 4 : 5
  }
  return [...rows]
    .sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code))
    .slice(0, count)
    .map(row => row.workCenterId)
}

// The Overview's four requests as it sends them on load (spec section 6): the urgency rows, then
// the 8 most urgent with their figures, beside the plant cards and the production chart
async function loadOverview(user: Api) {
  const started = performance.now()
  const [rows, plant, production] = await Promise.all([
    (async () => {
      const urgency = await traced(workCentersOf(user, `include=${OVERVIEW_URGENCY}`))
      const ids = mostUrgent(urgency.value, Date.now(), OVERVIEW_ROW_COUNT)
      const top = await traced(
        workCentersOf(user, `workCenterIds=${ids.join(',')}&include=${OVERVIEW_ROWS}`),
      )
      expect(top.value).toHaveLength(OVERVIEW_ROW_COUNT)
      return { urgency, top }
    })(),
    traced(plantOf(user)),
    traced(chartOf(user)),
  ])
  const totalMs = Math.round(performance.now() - started)
  expect(plant.value.errors).toEqual([])
  const withLine = async (read: { clientMs: number; traceId: string }) =>
    summary({ clientMs: read.clientMs, line: await lineOf('monitoring.read', read.traceId) })
  return {
    totalMs,
    urgency: await withLine(rows.urgency),
    rows: await withLine(rows.top),
    plant: await withLine(plant),
    production: await withLine(production),
  }
}

const passesOf = (overview: Awaited<ReturnType<typeof loadOverview>>) =>
  overview.urgency.passes +
  overview.rows.passes +
  overview.plant.passes +
  overview.production.passes

describe('Monitoring API on the real services', () => {
  // The ten-section reads by work center count, and the plant reads by floor, cold
  const everySectionReads = new Map<number, Read>()
  const plantReads = new Map<number, { plant: Read; production: Read }>()

  it.each(FLOOR_SIZES)(
    'measures the requests and their downstream calls at %i work centers',
    async size => {
      const { api: admin } = await loginAsAdmin()
      const floor = await seedFloor(admin, { workCenters: size })
      const ids = floor.workCenters.map(wc => wc.id)
      const user = await createRestrictedUser(admin, EVERY_PERMISSION, ids)
      const measured: Record<string, unknown> = {}
      results[String(size)] = measured

      measured.oee = {
        physical: await measureOee(admin, floor, ids[0], 1),
        // The virtual work center composes the first three; the first one's pass is the one above
        virtual: await measureOee(admin, floor, floor.virtualWorkCenterId, 3),
      }

      // The Live floor: one request for every tile, the user's work centers by default
      const liveFloor = await firstColdWarm(workCentersOf(user, `include=${LIVE_FLOOR}`))
      expect(liveFloor.cold.value).toHaveLength(size)
      for (const row of liveFloor.cold.value) expect(row.errors).toEqual([])
      // One current-shift pass per work center
      expect(liveFloor.cold.line.passes).toBe(size)
      measured.liveFloor = {
        first: summary(liveFloor.first, size),
        cold: summary(liveFloor.cold, size),
        warm: summary(liveFloor.warm, size),
      }

      if (size === FLOOR_SIZES[0]) {
        const single = await createRestrictedUser(admin, EVERY_PERMISSION, [ids[0]])
        const one = await cold(workCentersOf(single, `include=${EVERY_SECTION}`))
        expect(one.value).toHaveLength(1)
        expect(one.value[0].errors).toEqual([])
        everySectionReads.set(1, one.line)
        measured.everySectionOne = summary(one)
      }
      const every = await cold(workCentersOf(user, `include=${EVERY_SECTION}`))
      expect(every.value).toHaveLength(size)
      for (const row of every.value) expect(row.errors).toEqual([])
      // The current and the previous shift's pass of each work center
      expect(every.line.passes).toBe(2 * size)
      everySectionReads.set(size, every.line)
      measured.everySection = summary(every)

      const plant = await cold(plantOf(user))
      expect(plant.value.errors).toEqual([])
      const production = await cold(chartOf(user))
      plantReads.set(size, { plant: plant.line, production: production.line })
      measured.plant = summary(plant)
      measured.production = summary(production)

      // Downstream calls: the same for 1, 10 and 50 work centers, only chunks added at 400. The
      // plant figures cover the whole plant, whose size the reads log.
      const index = FLOOR_SIZES.indexOf(size)
      const smaller = index === 0 ? 1 : (FLOOR_SIZES[index - 1] as number)
      expectOnlyChunksAdded(everySectionReads.get(smaller) as Read, every.line)
      if (index > 0) {
        const before = plantReads.get(smaller) as { plant: Read; production: Read }
        expectOnlyChunksAdded(before.plant, plant.line)
        expectOnlyChunksAdded(before.production, production.line)
      }

      if (size === FLOOR_SIZES[FLOOR_SIZES.length - 1]) {
        const first = await loadOverview(user)
        await freshWindow()
        await dropPasses()
        const coldLoad = await loadOverview(user)
        // Read before the passes' 30 s lifetime ends: what the Overview's cold load stored
        measured.passMemory = await passMemory()
        const warm = await loadOverview(user)
        expect(passesOf(warm)).toBe(0)
        measured.overview = { first, cold: coldLoad, warm }
      }
    },
    30 * 60_000,
  )

  it('computes each pass once when 10 users ask for the same 10 work centers within 30 s', async () => {
    const { api: admin } = await loginAsAdmin()
    const floor = await seedFloor(admin, { workCenters: 10 })
    const ids = floor.workCenters.map(wc => wc.id).sort()
    const users = await Promise.all(
      Array.from({ length: 10 }, () =>
        createRestrictedUser(admin, ['accessWebApp', 'readOee'], ids),
      ),
    )

    await freshWindow()
    await dropPasses()
    const reads = await Promise.all(users.map(user => measure(workCentersOf(user, 'include=oee'))))
    const lines = reads.map(read => read.line)

    for (const { value: rows } of reads) {
      expect(rows.map(row => row.workCenterId).sort()).toEqual(ids)
      for (const row of rows) {
        expect(row.errors).toEqual([])
        expect(row.oee).toMatchObject({ status: 'ok' })
      }
    }
    expect(lines.reduce((total, line) => total + line.passes, 0)).toBe(10)
    results.tenUsers = lines.map(line => ({ passes: line.passes, durationMs: line.durationMs }))
  }, 300_000)

  it('loads nothing while nobody asks for 60 s', async () => {
    const { api: admin } = await loginAsAdmin()
    // Its virtual work center needs two contributors at least
    const floor = await seedFloor(admin, { workCenters: 2 })

    // A request loads, and its oee.loaded line shows: the check below would see a load
    await dropPasses()
    const asked = await traced(
      workCentersOf(admin, `workCenterIds=${floor.workCenters[0].id}&include=oee`),
    )
    await lineOf('oee.loaded', asked.traceId)

    const idleFrom = new Date()
    await sleep(60_000)
    // The log file can lag a moment behind the service
    await sleep(1_000)
    const loads = await readPerformanceLog('oee.loaded', idleFrom)
    expect(loads.filter(line => line.traceId !== asked.traceId)).toEqual([])
  }, 180_000)

  describe('on a small floor', () => {
    let admin: Api
    let adminId: string
    let floor: SeededFloor
    let ids: string[]
    // A work center the restricted users below are not given, making a unit no other one makes
    let hidden: { id: string; uom: string }

    beforeAll(async () => {
      ;({ api: admin, userId: adminId } = await loginAsAdmin())
      floor = await seedFloor(admin, { workCenters: 3 })
      ids = floor.workCenters.map(wc => wc.id).sort()
      hidden = await seedPressWithOwnUnit(admin, floor)
    }, 300_000)

    it('routes /api/v1/monitoring/* through the gateway to the performance service, behind authentication', async () => {
      const user = await createRestrictedUser(admin, EVERY_PERMISSION, ids)

      const rows = await workCentersOf(user, 'include=state')()
      const gatewayRows = await user.get<Row[]>(
        'gateway',
        '/api/v1/monitoring/work-centers?include=state',
      )
      // Each state as the service answers it directly; `asOf` is each answer's own moment
      const states = (answer: Row[]) =>
        Object.fromEntries(
          answer.map(row => [row.workCenterId, (row.state as { value: string }).value]),
        )
      expect(gatewayRows.map(row => row.workCenterId).sort()).toEqual(ids)
      expect(states(gatewayRows)).toEqual(states(rows))
      expect((await user.get<Plant>('gateway', '/api/v1/monitoring/plant')).errors).toEqual([])
      expect(
        (await user.get<Chart>('gateway', '/api/v1/monitoring/production?range=currentShift'))
          .series.length,
      ).toBeGreaterThan(0)
      for (const path of ['/api/v1/oee', '/api/v1/oee/series']) {
        await expect(
          user.get('gateway', `${path}?workCenterId=${ids[0]}&range=currentShift`),
        ).resolves.toBeTruthy()
      }

      // Without a token the performance service's authentication answers
      await expect(new Api().get('gateway', '/api/v1/monitoring/work-centers')).rejects.toThrow(
        /answered 401: .*auth\.unauthenticated/,
      )
      // A path no router names reaches no service: the gateway itself answers, with no JSON
      await expect(user.get('gateway', '/api/v1/unrouted')).rejects.toThrow(/answered 404: null/)
    })

    it('leaves out a work center the user does not have, yet counts it in the plant figures', async () => {
      const user = await createRestrictedUser(admin, EVERY_PERMISSION, ids)

      const rows = await workCentersOf(user, 'include=state')()
      expect(rows.map(row => row.workCenterId).sort()).toEqual(ids)
      const asked = await workCentersOf(
        user,
        `workCenterIds=${hidden.id},${ids[0]}&include=state`,
      )()
      expect(asked.map(row => row.workCenterId)).toEqual([ids[0]])
      for (const path of ['/api/v1/oee', '/api/v1/oee/series']) {
        await expect(
          user.get('performance', `${path}?workCenterId=${hidden.id}&range=currentShift`),
        ).rejects.toThrow(/answered 404/)
        // A work center the user has answers, so the refusal is the visibility rule
        await expect(
          user.get('performance', `${path}?workCenterId=${ids[0]}&range=currentShift`),
        ).resolves.toBeTruthy()
      }

      // The plant figures cover every work center whoever asks: the same as for the admin, who
      // has the hidden one
      const [mine, admins] = await Promise.all([
        user.get<Plant>('performance', '/api/v1/monitoring/plant'),
        admin.get<Plant>('performance', '/api/v1/monitoring/plant'),
      ])
      expect(mine.errors).toEqual([])
      expect(mine.states?.total).toBe(admins.states?.total)
      expect(mine.oee?.workCenterCount).toBe(admins.oee?.workCenterCount)
      // The hidden work center's 60 strokes of 4 parts are in the chart, in its own unit
      const chart = await user.get<Chart>(
        'performance',
        '/api/v1/monitoring/production?range=currentShift',
      )
      expect(chart.series.find(series => series.uom === hidden.uom)?.totals.good).toBe(240)
    })

    it('answers a section only with its permission, and the plant figures only with readPlantMetrics', async () => {
      const withoutOee = await createRestrictedUser(
        admin,
        EVERY_PERMISSION.filter(code => code !== 'readOee'),
        ids,
      )
      const rows = await workCentersOf(withoutOee, 'include=state,job,oee')()
      expect(rows).toHaveLength(ids.length)
      for (const row of rows) {
        expect(row.oee).toBeNull()
        expect(row.errors).toEqual([
          expect.objectContaining({ section: 'oee', code: 'auth.insufficient_permissions' }),
        ])
        expect(row.state).toMatchObject({ value: 'running' })
        expect(row.job).toMatchObject({ jobOrderId: expect.any(String) })
      }

      const withoutPlant = await createRestrictedUser(
        admin,
        EVERY_PERMISSION.filter(code => code !== 'readPlantMetrics'),
        ids,
      )
      for (const path of [
        '/api/v1/monitoring/plant',
        '/api/v1/monitoring/production?range=currentShift',
      ]) {
        await expect(withoutPlant.get('performance', path)).rejects.toThrow(/answered 403/)
      }
    })

    it('answers 200 with every section production does not serve while production is stopped', async () => {
      const [unplanned, planned, running] = ids
      const minute = Math.floor(Date.now() / 60_000) * 60_000
      const at = (offsetMin: number) => new Date(minute + offsetMin * 60_000).toISOString()
      const suffix = randomUUID().slice(0, 8)
      await admin.post('performance', '/api/v1/unplanned-stops', {
        workCenterId: unplanned,
        startAt: at(-3),
      })
      const reason = await admin.post<Created>('performance', '/api/v1/reasons', {
        code: `CHANGEOVER-${suffix}`,
        name: `Changeover ${suffix}`,
        usages: ['planned_stop'],
      })
      const stop = await admin.post<Created>('performance', '/api/v1/planned-stops', {
        workCenterId: planned,
        reasonId: reason._id,
        plannedOwnerId: adminId,
        plannedStartAt: at(-3),
        plannedEndAt: at(30),
      })
      await admin.post('performance', `/api/v1/planned-stops/${stop._id}/start`, {
        actualStartAt: at(-3),
      })

      await stopService('production')
      let rows: Row[]
      try {
        rows = await workCentersOf(
          admin,
          `workCenterIds=${ids.join(',')}&include=state,job,production,stops,operators,signal`,
        )()
      } finally {
        await startService('production')
      }

      const unavailable = (section: string) => ({
        section,
        code: 'monitoring.section_unavailable',
      })
      const rowOf = (id: string) => rows.find(row => row.workCenterId === id) as Row
      expect(rows).toHaveLength(3)
      for (const row of rows) {
        expect(row.job).toBeNull()
        expect(row.production).toBeNull()
        expect(row.operators).toEqual([])
        expect(['receiving', 'not_receiving']).toContain(row.signal)
      }
      expect(rowOf(unplanned).stops).toMatchObject({
        unplanned: { source: 'manual', reasonId: null },
        planned: null,
      })
      expect(rowOf(planned).stops).toMatchObject({
        unplanned: null,
        planned: { source: 'manual', reasonId: reason._id, reasonName: `Changeover ${suffix}` },
      })
      expect(rowOf(running).stops).toEqual({ unplanned: null, planned: null })
      // The stops decide the state first, so an open stop shows without production
      expect(rowOf(unplanned).state).toMatchObject({ value: 'unplanned_stop' })
      expect(rowOf(planned).state).toMatchObject({ value: 'planned_stop' })
      expect(rowOf(running).state).toBeNull()
      for (const id of [unplanned, planned]) {
        expect(rowOf(id).errors).toEqual([
          expect.objectContaining(unavailable('job')),
          expect.objectContaining(unavailable('production')),
        ])
      }
      expect(rowOf(running).errors).toEqual([
        expect.objectContaining(unavailable('state')),
        expect.objectContaining(unavailable('job')),
        expect.objectContaining(unavailable('production')),
      ])
    })
  })
})

// A press on the floor's shift like seedFloor's, with a running job order and 60 strokes in it,
// whose product is counted in a unit no other work center makes
async function seedPressWithOwnUnit(api: Api, floor: SeededFloor) {
  const code = `OWN-${randomUUID().slice(0, 8).toUpperCase()}`
  const line = await createPressLine(api, code, floor.workCenters[0].line.shift._id)
  const uom = `u-${code.slice(4).toLowerCase()}`
  const unit = await api.post<Created>('production', '/api/v1/uoms', {
    code: `${code}-UNIT`,
    name: `${code} unit`,
    symbol: uom,
  })
  const product = await api.post<Created>('production', '/api/v1/products', {
    code: `${code}-ITEM`,
    name: `${code} item`,
    kind: 'finished',
    uomId: unit._id,
  })
  const press = { ...line, product }
  const minute = Math.floor(Date.now() / 60_000) * 60_000
  const at = (offsetMin: number) => new Date(minute + offsetMin * 60_000)
  await createStandard(api, press, at(-180), 40, 4)
  await startJobOrder(api, press, `JO-${code}`, at(-120), at(360))
  // The counter's first reading comes before the job order starts: telemetry counts a counter's
  // first reading ever in full, as one without a baseline, and this press's output is its strokes
  await publishSamples(press.deviceKey, 'strokes', [
    { value: 1000, time: at(-125) },
    ...Array.from({ length: 60 }, (_, k) => ({ value: 1001 + k, time: at(-60 + k) })),
  ])
  await strokesIngested(press, at(-125), at(0), 60)
  return { id: press.press._id, uom }
}
