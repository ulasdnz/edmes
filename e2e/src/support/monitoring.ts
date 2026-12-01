import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { MongoClient } from 'mongodb'
import { expect, inject } from 'vitest'
import { type Api, eventually } from './api.js'
import { type LogLine, readPerformanceLog } from './perf-log.js'
import { oeeOf, type SeededFloor } from './seed-floor.js'

// What the monitoring suites share: the requests the screens send, reading each request's figures
// from its own log line, and the pass cache in Redis.

// Every section's permission (spec 3.1) and the plant figures'
export const EVERY_PERMISSION = [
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
export const EVERY_SECTION =
  'state,shift,job,production,stops,operators,oee,oeePrevious,timeline,signal'

// What the screens ask (spec section 6)
export const LIVE_FLOOR = 'state,job,production,oee,operators'
export const OVERVIEW_URGENCY = 'state,stops'
export const OVERVIEW_ROWS = 'job,production,oee,oeePrevious,timeline,operators,signal'
export const OVERVIEW_ROW_COUNT = 8

// An internal batch carries at most two items per work center (a work center here binds two tags),
// and the smallest batch holds 200. So a batch over n work centers is one call while 2n fits, and
// at most ceil(2n / 200) calls beyond that.
const ITEMS_PER_WORK_CENTER = 2
const SMALLEST_BATCH = 200

// A live pass ends at now rounded down to the 30 s boundary
const LIVE_WINDOW_MS = 30_000

type Calls = Record<string, number>
export type Read = LogLine & {
  endpoint: 'work-centers' | 'plant' | 'production'
  include?: string[]
  workCenters: number
  durationMs: number
  downstreamCalls: Calls
  // The slowest call to each service, and the longest the event loop was held, while it ran
  downstreamMaxMs: Calls
  eventLoopDelayMaxMs: number
  cacheHits: number
  cacheMisses: number
  passes: number
}
export type Row = {
  workCenterId: string
  code: string
  errors: Array<{ section: string; code: string }>
  [section: string]: unknown
}
export type Plant = {
  oee: { workCenterCount: number } | null
  states: { total: number } | null
  errors: unknown[]
}
export type Chart = { series: Array<{ uom: string | null; totals: { good: number } }> }
type Measured<T> = { value: T; clientMs: number; line: Read }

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
const PASS_KEYS = 'performance:pass:v3:*'

// Drops the passes cached in Redis, as their 30 s and 60 s lifetimes ending would: a refresh, which
// still finds the closed periods kept in MongoDB (closed-period figures spec)
export async function dropRedisPasses() {
  await redisScript(
    "for _, key in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('UNLINK', key) end return 0",
    PASS_KEYS,
  )
}

// Drops every pass kept in performance's MongoDB
export async function dropKeptPasses() {
  const client = await MongoClient.connect(inject('mongoUrl'))
  try {
    await client.db('e2e-performance').collection('kept_passes').deleteMany({})
  } finally {
    await client.close()
  }
}

// Drops every pass, cached and kept: the next request computes them all
export async function dropPasses() {
  await Promise.all([dropRedisPasses(), dropKeptPasses()])
}

// The streams whose events make performance drop cached entries the reads count: every
// work_center.* event drops the active physical ids (and some a work center's shifts), and user
// events drop names
const CACHE_STREAMS = ['events.work_center', 'events.user']

// The streams of ARGV[2..] whose ARGV[1] group has not yet read and acknowledged every entry. The
// consumer acknowledges an entry after its handler ran.
const GROUP_BEHIND = `
local function field(reply, name)
  for i = 1, #reply, 2 do
    if reply[i] == name then return reply[i + 1] end
  end
end
local behind = {}
for i = 2, #ARGV do
  local key = ARGV[i]
  if redis.call('EXISTS', key) == 1 then
    local last = field(redis.call('XINFO', 'STREAM', key), 'last-generated-id')
    local caughtUp = false
    for _, group in ipairs(redis.call('XINFO', 'GROUPS', key)) do
      if field(group, 'name') == ARGV[1] then
        caughtUp = field(group, 'last-delivered-id') == last and field(group, 'pending') == 0
      end
    end
    if not caughtUp then behind[#behind + 1] = key end
  end
end
return table.concat(behind, ',')
`

// Waits until performance has handled every event published so far on CACHE_STREAMS. Its consumer
// reads them every 2 s, so an event the seeding published just before can otherwise drop an entry
// between the read that fills the caches and the one measured.
export async function eventsHandled() {
  await eventually(
    () => redisScript(GROUP_BEHIND, 'performance-service', ...CACHE_STREAMS),
    behind => behind === '',
  )
}

const ISO = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z'
const PASS_KEY = new RegExp(
  `^performance:pass:v3:([0-9a-f]{24}):(\\w+):.*:(${ISO}):(${ISO}):(${ISO}):(\\w+)$`,
)

// What Redis holds for the cached passes, by variant, period and part: the keys, the work centers,
// the memory Redis reports for them and the length of their JSON
export async function passMemory() {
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
export async function freshWindow(needMs = 20_000) {
  const left = LIVE_WINDOW_MS - (Date.now() % LIVE_WINDOW_MS)
  if (left < needMs) await sleep(left + 250)
}

// A request, sent with the headers given: a measurement adds the trace id the service logs it
// under, which tells its log lines from those of a request a millisecond before
export type Send<T> = (headers?: Record<string, string>) => Promise<T>

// The request's line of the event. The service writes it before it answers, and its log file can
// lag a moment behind.
export async function lineOf(event: string, traceId: string) {
  const [line] = await eventually(
    async () => (await readPerformanceLog(event, new Date(0))).filter(l => l.traceId === traceId),
    lines => lines.length > 0,
  )
  return line as Read
}

export async function traced<T>(send: Send<T>) {
  const traceId = randomUUID()
  const started = performance.now()
  const value = await send({ 'x-trace-id': traceId })
  return { value, clientMs: Math.round(performance.now() - started), traceId }
}

export async function measure<T>(send: Send<T>, event = 'monitoring.read'): Promise<Measured<T>> {
  const { value, clientMs, traceId } = await traced(send)
  return { value, clientMs, line: await lineOf(event, traceId) }
}

// After a first request filled the five-minute caches (snapshots, shifts, policy), with every pass
// dropped: what the first request after a 30 s boundary costs while someone watches the floor. The
// events published before are handled first, so none drops a cache between the two requests.
export async function cold<T>(send: Send<T>) {
  await eventsHandled()
  await send()
  await dropPasses()
  return measure(send)
}

// The first request, then a cold and a warm one within one 30 s window
export async function firstColdWarm<T>(send: Send<T>) {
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
export function summary({ clientMs, line }: { clientMs: number; line: Read }, passKeys?: number) {
  const figures = {
    clientMs,
    durationMs: line.durationMs,
    workCenters: line.workCenters,
    passes: line.passes,
    downstreamCalls: line.downstreamCalls,
    downstreamMaxMs: line.downstreamMaxMs,
    eventLoopDelayMaxMs: line.eventLoopDelayMaxMs,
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
export function expectOnlyChunksAdded(smaller: Read, larger: Read) {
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
export async function measureOee(
  api: Api,
  floor: SeededFloor,
  workCenterId: string,
  passKeys: number,
) {
  const read = await measure(
    headers => oeeOf(api.with(headers ?? {}), workCenterId, floor.from, floor.to),
    'oee.read',
  )
  return summary(read, passKeys)
}

export const workCentersOf =
  (user: Api, query: string): Send<Row[]> =>
  headers =>
    user.with(headers ?? {}).get<Row[]>('performance', `/api/v1/monitoring/work-centers?${query}`)
export const plantOf =
  (user: Api): Send<Plant> =>
  headers =>
    user.with(headers ?? {}).get<Plant>('performance', '/api/v1/monitoring/plant')
export const chartOf =
  (user: Api, range = 'currentShift'): Send<Chart> =>
  headers =>
    user
      .with(headers ?? {})
      .get<Chart>('performance', `/api/v1/monitoring/production?range=${range}`)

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
export async function loadOverview(user: Api) {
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

export const passesOf = (overview: Awaited<ReturnType<typeof loadOverview>>) =>
  overview.urgency.passes +
  overview.rows.passes +
  overview.plant.passes +
  overview.production.passes
