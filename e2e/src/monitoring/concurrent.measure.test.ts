import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { MongoClient } from 'mongodb'
import mqtt from 'mqtt'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import type { ServiceName } from '../global-setup.js'
import { Api, loginAsAdmin } from '../support/api.js'
import {
  chartOf,
  dropPasses,
  EVERY_PERMISSION,
  freshWindow,
  LIVE_FLOOR,
  lineOf,
  loadOverview,
  measure,
  type Read,
  type Row,
  type Send,
  summary,
  workCentersOf,
} from '../support/monitoring.js'
import { type LogLine, readPerformanceLog } from '../support/perf-log.js'
import { oeeOf, plantClock } from '../support/seed-floor.js'
import {
  SHIFT as SEEDED_SHIFT_MS,
  type SeededHistory,
  seedHistory,
} from '../support/seed-history.js'
import { createRestrictedUser } from '../support/users.js'

// The monitoring API when requests come together, as they run in a plant: the services in
// containers under their docker-compose.yml limits (vitest.concurrent.config.ts), a plant of 460 work
// centers with 30 days of history (seed-history.ts). It measures:
// - one single-request pass (the Live floor at 10, 50 and 400 and the Overview, cold and warm), to
//   compare with the runs before the process-wide load limit;
// - long chart ranges loaded at once from different 30 s windows, so they share no pass: two and
//   three last30Days, and two last30Days beside a last7Days and the Live floor at 400, that last one
//   also while telemetry takes in the capacity suite's load model;
// - the plant's 400 operators, one a physical work center, logging in at once (Ruling 41): the
//   operators' names call during and after the burst, how long the burst takes to clear and how long
//   user-service is held.
// The numbers go to concurrent-measure.json in the run's log folder.

// MEASURE_PLANT measures another plant size; the floors measured are those that fit in it
const PLANT = Number(process.env.MEASURE_PLANT ?? 460)
const FLOOR_SIZES = [10, 50, 400].filter(size => size <= PLANT)
const LARGEST = FLOOR_SIZES[FLOOR_SIZES.length - 1] as number
const WINDOW_MS = 30_000
// The capacity suite's load model (broker-capacity.capacity.test.ts): 500 messages a second, each
// of 50 machines reading its run state and 9 counters once a second, published at QoS 1 with
// payloads padded to 150 bytes
const INGEST_MACHINES = 50
const INGEST_NODES = ['run', ...Array.from({ length: 9 }, (_, k) => `counter-${k + 1}`)]
const INGEST_PAYLOAD_BYTES = 150
const INGEST_WARM_UP_SECONDS = 30
// One operator a physical work center of the measured plant (Ruling 41)
const BURST_OPERATORS = LARGEST
const OPERATOR_PASSWORD = 'E2e-Operator-2026'

const results: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'concurrent-measure.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
})

const run = promisify(execFile)
const docker = async (...args: string[]) =>
  (await run('docker', args, { maxBuffer: 64 * 1024 * 1024 })).stdout

const containerOf = (service: ServiceName) => {
  const id = inject('containerIds')[service]
  if (!id) throw new Error(`${service} does not run in a container`)
  return id
}

// Clears the peak RSS of the service's node process (clear_refs 5), so the next reading is this
// scenario's peak
async function resetPeakRss(service: ServiceName) {
  await docker(
    'exec',
    containerOf(service),
    'sh',
    '-c',
    'for p in $(pidof node); do echo 5 > /proc/$p/clear_refs; done',
  )
}

// The node process's RSS and its peak since the last reset, the container's cgroup now and at its
// peak since it started, and the container's state
async function memoryOf(service: ServiceName) {
  const id = containerOf(service)
  const [inside, state] = await Promise.all([
    docker(
      'exec',
      id,
      'sh',
      '-c',
      'for p in $(pidof node); do grep -E "^Vm(RSS|HWM):" /proc/$p/status; done; echo "cgroup_peak $(cat /sys/fs/cgroup/memory.peak)"; echo "cgroup_current $(cat /sys/fs/cgroup/memory.current)"',
    ),
    docker('inspect', '--format', '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}', id),
  ])
  const field = (name: string) => Number(new RegExp(`^${name}:?\\s+(\\d+)`, 'm').exec(inside)?.[1])
  const mb = (bytes: number) => Math.round(bytes / 2 ** 20)
  const [status, exitCode, oomKilled] = state.trim().split(' ')
  return {
    rssMb: mb(field('VmRSS') * 1024),
    peakRssMb: mb(field('VmHWM') * 1024),
    cgroupCurrentMb: mb(field('cgroup_current')),
    cgroupPeakSinceStartMb: mb(field('cgroup_peak')),
    status,
    exitCode: Number(exitCode),
    oomKilled: oomKilled === 'true',
  }
}

async function serviceLog(service: ServiceName, event: string, from: number, to: number) {
  const log = await readFile(resolve(inject('logDir'), `${service}.log`), 'utf8')
  return log
    .split('\n')
    .flatMap(line => {
      try {
        return [JSON.parse(line) as LogLine]
      } catch {
        return []
      }
    })
    .filter(l => {
      const at = Date.parse(l.timestamp)
      return l.event === event && at >= from && at <= to
    })
}

// The most intervals open at once, and the most weight they held together
function overlap(intervals: Array<{ start: number; end: number; weight: number }>) {
  const edges = intervals
    .flatMap(i => [
      { at: i.start, count: 1, weight: i.weight },
      { at: i.end, count: -1, weight: -i.weight },
    ])
    .sort((a, b) => a.at - b.at || a.count - b.count)
  let count = 0
  let weight = 0
  let maxCount = 0
  let maxWeight = 0
  for (const edge of edges) {
    count += edge.count
    weight += edge.weight
    maxCount = Math.max(maxCount, count)
    maxWeight = Math.max(maxWeight, weight)
  }
  return { maxCount, maxWeight: Math.round(maxWeight) }
}

// Performance's loads in the scenario, from their oee.loaded lines: each one's weight and heap, and
// how much of the bound the loads open at once held. A line is written when the load's contexts are
// in; the load holds its weight from its first fetch to the end of its passes' computation, a little
// longer than the line's duration.
// Every seeded work center runs the same shifts, so a current-shift load weighs, per work center, the
// time from the current shift's start to its `to`, now floored to 30 s when its request came, inside
// the scenario: from shortly after the shift's start (the seed measures 4 hours in) to well under its
// 8 hours. Its weight is rounded to 0.01 on the line. The other ranges weigh otherwise per work center:
// the previous shift a whole 8 hours, today the hours since plant midnight, the long ranges days.
const DAY_MS = 24 * 60 * 60_000
const isCurrentShiftLoad = (l: LogLine, from: number, to: number) => {
  const perWorkCenter = (l.workCenterDays as number) / (l.workCenters as number)
  const rounding = 0.005 / (l.workCenters as number)
  return (
    perWorkCenter >= (from - 30_000 - shiftStartMs) / DAY_MS - rounding &&
    perWorkCenter <= (to - shiftStartMs) / DAY_MS + rounding
  )
}

// The current shift's start, from the seed
let shiftStartMs = 0

// Plant midnight of the plant day `at` falls in (the plant's offset is a whole number of minutes)
const plantMidnight = (at: number) => {
  const { hour, minute } = plantClock(new Date(at))
  return at - (hour * 60 + minute) * 60_000 - (at % 60_000)
}

// Why isCurrentShiftLoad cannot tell the lanes apart in a scenario from `from` to `to`, or null: the
// run went past the seeded shift's end, or the shift started within the scenario's span of plant
// midnight, so `today` and the current shift weigh alike per work center
function splitProblemOf(from: number, to: number): string | null {
  const shiftEnd = shiftStartMs + SEEDED_SHIFT_MS
  if (to >= shiftEnd) {
    return `the run went past the seeded shift's end, ${new Date(shiftEnd).toISOString()}`
  }
  const span = to - from + 30_000
  for (const midnight of new Set([plantMidnight(from), plantMidnight(to)])) {
    if (Math.abs(midnight - shiftStartMs) <= span) {
      return `the seeded shift started ${new Date(shiftStartMs).toISOString()}, within the scenario's ${span} ms of plant midnight ${new Date(midnight).toISOString()}`
    }
  }
  return null
}

async function loadsBetween(from: number, to: number) {
  const lines = (await readPerformanceLog('oee.loaded', new Date(from))).filter(
    l => Date.parse(l.timestamp) <= to,
  )
  const loads = lines.map(l => {
    const end = Date.parse(l.timestamp)
    const heap = l.heapUsedMb as { start: number; loaded: number }
    return {
      at: l.timestamp,
      durationMs: l.durationMs as number,
      workCenters: l.workCenters as number,
      workCenterDays: l.workCenterDays as number,
      currentShift: isCurrentShiftLoad(l, from, to),
      heapStartMb: heap.start,
      heapLoadedMb: heap.loaded,
      start: end - (l.durationMs as number),
      end,
    }
  })
  const interval = (l: (typeof loads)[number]) => ({
    start: l.start,
    end: l.end,
    weight: l.workCenterDays,
  })
  return {
    count: loads.length,
    peakHeapLoadedMb: Math.max(0, ...loads.map(l => l.heapLoadedMb)),
    peakHeapStartMb: Math.max(0, ...loads.map(l => l.heapStartMb)),
    heaviestLoad: Math.max(0, ...loads.map(l => l.workCenterDays)),
    atOnce: overlap(loads.map(interval)),
    historyAtOnce: overlap(loads.filter(l => !l.currentShift).map(interval)),
    loads: loads.map(({ start: _s, end: _e, ...rest }) => rest),
  }
}

// Performance's full garbage collections in the scenario, from its --trace-gc lines
// (traceGcServices): the heap before and after each, in MB. A trace line carries the time since the
// process started, not the clock, so the scenario's lines are those written to the log between its
// start and its end: the log's length then.
const FULL_GC = /Mark-Compact.*? ([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB/

const performanceLog = () => resolve(inject('logDir'), 'performance.log')
const performanceLogLength = async () => (await stat(performanceLog())).size

// The JSON lines performance wrote between two lengths of its log
async function performanceLinesBetween(fromByte: number, toByte: number) {
  const log = (await readFile(performanceLog())).subarray(fromByte, toByte).toString('utf8')
  return log.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line) as LogLine]
    } catch {
      return []
    }
  })
}

// Every section that failed while the scenario ran, as performance logs it: monitoring.section_failed
// for a known failure, error.unexpected for any other (failure-log.ts)
async function sectionFailuresBetween(fromByte: number, toByte: number) {
  return (await performanceLinesBetween(fromByte, toByte))
    .filter(l => l.event === 'monitoring.section_failed' || l.event === 'error.unexpected')
    .map(l => ({
      event: l.event,
      section: l.section,
      endpoint: l.endpoint,
      range: l.range,
      error: l.error,
      timestamp: l.timestamp,
      traceId: l.traceId,
    }))
}

// Over the scenario's requests (monitoring.read and oee.read): each service's slowest call as
// performance saw it, and the longest the event loop was held
async function readsBetween(fromByte: number, toByte: number) {
  const reads = (await performanceLinesBetween(fromByte, toByte)).filter(
    l => l.event === 'monitoring.read' || l.event === 'oee.read',
  )
  const slowestMs: Record<string, number> = {}
  for (const read of reads) {
    for (const [service, ms] of Object.entries(
      (read.downstreamMaxMs as Record<string, number>) ?? {},
    )) {
      slowestMs[service] = Math.max(slowestMs[service] ?? 0, ms)
    }
  }
  return {
    count: reads.length,
    slowestMs,
    eventLoopDelayMaxMs: Math.max(0, ...reads.map(l => (l.eventLoopDelayMaxMs as number) ?? 0)),
  }
}

async function fullGcsBetween(fromByte: number, toByte: number) {
  const log = (await readFile(performanceLog())).subarray(fromByte, toByte).toString('utf8')
  const gcs = log.split('\n').flatMap(line => {
    const gc = FULL_GC.exec(line)
    return gc ? [{ beforeMb: Number(gc[1]), afterMb: Number(gc[3]) }] : []
  })
  return {
    count: gcs.length,
    peakAfterMb: Math.max(0, ...gcs.map(g => g.afterMb)),
    peakBeforeMb: Math.max(0, ...gcs.map(g => g.beforeMb)),
    gcs,
  }
}

// The internal calls a service answered in the scenario (it logs every request: httpLogServices),
// their slowest time inside it, and the most it held at once
async function calleeCallsBetween(service: ServiceName, from: number, to: number) {
  const lines = (await serviceLog(service, 'http.request.completed', from, to)).filter(l =>
    String(l.path).startsWith('/internal/'),
  )
  const byPath: Record<string, number> = {}
  for (const l of lines) byPath[l.path as string] = (byPath[l.path as string] ?? 0) + 1
  const durations = lines.map(l => l.duration as number)
  return {
    calls: lines.length,
    byPath,
    slowestMs: Math.max(0, ...durations),
    inFlight: overlap(
      lines.map(l => {
        const end = Date.parse(l.timestamp)
        return { start: end - (l.duration as number), end, weight: 1 }
      }),
    ).maxCount,
  }
}

const windowOf = (at: number) => Math.floor(at / WINDOW_MS)

// Waits until `ms` before the next 30 s boundary
async function beforeBoundary(ms: number) {
  const left = WINDOW_MS - (Date.now() % WINDOW_MS)
  await sleep(left > ms ? left - ms : left + WINDOW_MS - ms)
}

// Waits until `ms` after the next 30 s boundary
async function afterBoundary(ms: number) {
  await sleep(WINDOW_MS - (Date.now() % WINDOW_MS) + ms)
}

type Outcome = {
  name: string
  sentAt: string
  window: number
  clientMs: number
  ok: boolean
  error?: string
  durationMs?: number
  passes?: number
  downstreamCalls?: Record<string, number>
  downstreamMaxMs?: Record<string, number>
  eventLoopDelayMaxMs?: number
  value?: unknown
  // The Overview's four requests, each with its own figures
  overview?: unknown
}

// One request, its time on the client and its own monitoring.read line (oee.read for GET /oee); a
// failed request is recorded, not thrown, so the scenario's other requests are still recorded
async function send(
  name: string,
  request: Send<unknown>,
  event: 'monitoring.read' | 'oee.read' = 'monitoring.read',
): Promise<Outcome> {
  const sentAt = Date.now()
  const traceId = randomUUID()
  const base = { name, sentAt: new Date(sentAt).toISOString(), window: windowOf(sentAt) }
  let value: unknown
  try {
    value = await request({ 'x-trace-id': traceId })
  } catch (error) {
    return { ...base, clientMs: Date.now() - sentAt, ok: false, error: String(error) }
  }
  const clientMs = Date.now() - sentAt
  const line: Read = await lineOf(event, traceId)
  return {
    ...base,
    clientMs,
    ok: true,
    durationMs: line.durationMs,
    passes: line.passes,
    downstreamCalls: line.downstreamCalls,
    downstreamMaxMs: line.downstreamMaxMs,
    eventLoopDelayMaxMs: line.eventLoopDelayMaxMs,
    value,
  }
}

const withoutValue = ({ value: _value, ...outcome }: Outcome) => outcome

async function redisEval(script: string, ...args: string[]) {
  return (
    await docker('exec', inject('containerIds').redis, 'redis-cli', 'EVAL', script, '0', ...args)
  ).trim()
}

// Drops the operators' names performance keeps, so the next request asks user-service for them
const dropNames = () =>
  redisEval(
    "for _, key in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('UNLINK', key) end return 0",
    'performance:user-name:v1:*',
  )

async function inChunks<T, R>(items: T[], size: number, task: (item: T, i: number) => Promise<R>) {
  const out: R[] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map((item, j) => task(item, i + j)))))
  }
  return out
}

const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return {
    count: values.length,
    min: sorted[0],
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
  }
}

// The capacity suite's machines as telemetry tags: each machine an edge device with its run state
// and 9 counters. No work center is bound to them, so the plant measured stays the 460.
async function createIngestTags(admin: Api) {
  type Created = { _id: string }
  const tagType = await admin.post<Created>('telemetry', '/api/v1/tag-types', {
    name: `Ingest ${Date.now().toString(36)}`,
  })
  const machines = Array.from(
    { length: INGEST_MACHINES },
    (_, m) => `ingest-${Date.now().toString(36)}-m${String(m + 1).padStart(3, '0')}`,
  )
  const counterTagIds: string[] = []
  for (const deviceKey of machines) {
    const tags = await Promise.all(
      INGEST_NODES.map(nodeId =>
        admin.post<Created>('telemetry', '/api/v1/tags', {
          name: `${deviceKey} ${nodeId}`,
          tagTypeId: tagType._id,
          behavior: nodeId === 'run' ? 'binary' : 'counter',
          binding: { deviceKey, nodeId },
        }),
      ),
    )
    counterTagIds.push((tags[1] as Created)._id)
  }
  return { machines, counterTagIds }
}

function payload(value: number, time: Date) {
  const sample = { value, time: time.toISOString(), pad: '' }
  const padding = INGEST_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(sample))
  return JSON.stringify({ ...sample, pad: 'x'.repeat(Math.max(0, padding)) })
}

// Every machine publishes its tags once a second over its own connection at QoS 1, as the
// capacity suite's plant does; the run state stops 3 minutes in every 30, each machine at its time
async function startIngesting(machines: string[]) {
  const { url, username, password } = inject('mqtt')
  const clients = await Promise.all(
    machines.map(() => mqtt.connectAsync(url, { username, password })),
  )
  const seconds: number[] = []
  let running = true
  const publishing = (async () => {
    const start = Date.now()
    for (let second = 0; running; second++) {
      await sleep(Math.max(0, start + second * 1000 - Date.now()))
      const time = new Date()
      await Promise.all(
        machines.flatMap((deviceKey, m) =>
          INGEST_NODES.map(nodeId => {
            const phase = Math.floor((m * 1800) / machines.length)
            const value = nodeId === 'run' ? ((second + phase) % 1800 < 180 ? 0 : 1) : second
            return clients[m].publishAsync(
              `devices/${deviceKey}/nodes/${nodeId}`,
              payload(value, time),
              { qos: 1 },
            )
          }),
        ),
      )
      seconds.push(Date.now() - time.getTime())
    }
  })()
  return {
    seconds,
    async stop() {
      running = false
      await publishing
      await Promise.all(clients.map(c => c.endAsync()))
    },
  }
}

describe('Monitoring API with requests at once, under compose limits, over 30 days of history', () => {
  let admin: Api
  let history: SeededHistory
  const users = new Map<number, Api>()

  beforeAll(async () => {
    admin = (await loginAsAdmin()).api
    history = await seedHistory(admin, PLANT)
    shiftStartMs = history.shiftStart.getTime()
    results.seed = {
      now: history.now.toISOString(),
      shiftStart: history.shiftStart.toISOString(),
      counts: history.counts,
      durationsMs: history.durationsMs,
    }
    const ids = history.workCenters.map(wc => wc.id)
    for (const size of FLOOR_SIZES) {
      users.set(size, await createRestrictedUser(admin, EVERY_PERMISSION, ids.slice(0, size)))
    }
  })

  const floor400 = () => users.get(LARGEST) as Api

  it(
    'one request at a time: the Live floor at 10, 50 and 400 and the Overview, cold and warm',
    async () => {
      // As monitoring.measure.test.ts measures them: the first request fills the five-minute caches,
      // the cold one finds no pass, the warm one shares the cold one's window when it left room
      const firstColdWarm = async <T>(request: Send<T>) => {
        const first = await measure(request)
        await freshWindow(25_000)
        await dropPasses()
        const cold = await measure(request)
        const warm = await measure(request)
        return { first: summary(first), cold: summary(cold), warm: summary(warm) }
      }
      const liveFloor: Record<string, unknown> = {}
      for (const size of FLOOR_SIZES) {
        liveFloor[size] = await firstColdWarm(
          workCentersOf(users.get(size) as Api, `include=${LIVE_FLOOR}`),
        )
      }
      const first = await loadOverview(floor400())
      await freshWindow(25_000)
      await dropPasses()
      const cold = await loadOverview(floor400())
      const warm = await loadOverview(floor400())
      results.single = { liveFloor, overview: { first, cold, warm } }
    },
    30 * 60_000,
  )

  // The five-minute caches filled for the plant, then every pass dropped: the scenario's requests
  // start cold, as the first ones after a 30 s boundary do
  async function coldStart() {
    await Promise.all([
      send('warm-up live floor', workCentersOf(floor400(), `include=${LIVE_FLOOR}`)),
      send('warm-up chart today', chartOf(floor400(), 'today')),
    ])
    await dropPasses()
    await Promise.all((['performance', 'production'] as const).map(resetPeakRss))
  }

  async function scenario(name: string, requests: () => Promise<Outcome[]>) {
    await coldStart()
    // The warm-up's lines land first
    await sleep(2000)
    const fromByte = await performanceLogLength()
    const from = Date.now()
    const outcomes = await requests()
    const to = Date.now()
    // The services write their logs to a pipe: let the last lines land
    await sleep(2000)
    const toByte = await performanceLogLength()
    const figures = {
      outcomes: outcomes.map(withoutValue),
      performanceLoads: await loadsBetween(from, to),
      performanceFullGcs: await fullGcsBetween(fromByte, toByte),
      performanceReads: await readsBetween(fromByte, toByte),
      sectionFailures: await sectionFailuresBetween(fromByte, toByte),
      splitProblem: splitProblemOf(from, to),
      productionCalls: await calleeCallsBetween('production', from, to),
      calleeCalls: {
        telemetry: await calleeCallsBetween('telemetry', from, to),
        'work-center': await calleeCallsBetween('work-center', from, to),
        user: await calleeCallsBetween('user', from, to),
      },
      memory: {
        performance: await memoryOf('performance'),
        production: await memoryOf('production'),
      },
    }
    results[name] = figures
    // The history and current-shift figures are only as good as the split
    expect(figures.splitProblem, `${name}: ${figures.splitProblem}`).toBeNull()
    // With the screens open together, no section may fail: not even one a response would mark
    // unavailable and still answer 200
    if (name === 'c' || name === 'cIngesting') {
      expect(figures.sectionFailures, `${name}: sections failed`).toEqual([])
    }
    for (const outcome of outcomes)
      expect(outcome.ok, `${outcome.name}: ${outcome.error}`).toBe(true)
    expect(figures.memory.performance.status).toBe('running')
    expect(figures.memory.production.status).toBe('running')
    // The answers too, which the figures leave out
    return { ...figures, outcomes }
  }

  const chart30 = (name: string) => send(name, chartOf(floor400(), 'last30Days'))

  it(
    'one last30Days alone, first then cold: the reference for the scenarios',
    async () => {
      const first = await chart30('last30Days first')
      await scenario('reference', async () => [await chart30('last30Days cold')])
      results.reference = { first: withoutValue(first), ...(results.reference as object) }
    },
    30 * 60_000,
  )

  it(
    '(a) two last30Days at once, from two 30 s windows',
    async () => {
      const { outcomes } = await scenario('a', async () => {
        await beforeBoundary(3000)
        const one = chart30('last30Days 1')
        await afterBoundary(1000)
        const two = chart30('last30Days 2')
        return Promise.all([one, two])
      })
      // Different windows, so neither waited on the other's passes
      expect(new Set(outcomes.map(o => o.window)).size).toBe(2)
      for (const o of outcomes) expect(o.passes).toBeGreaterThan(0)
    },
    30 * 60_000,
  )

  it(
    '(b) three last30Days at once, from three 30 s windows',
    async () => {
      const { outcomes } = await scenario('b', async () => {
        await beforeBoundary(3000)
        const one = chart30('last30Days 1')
        await afterBoundary(1000)
        const two = chart30('last30Days 2')
        await afterBoundary(1000)
        const three = chart30('last30Days 3')
        return Promise.all([one, two, three])
      })
      expect(new Set(outcomes.map(o => o.window)).size).toBe(3)
      for (const o of outcomes) expect(o.passes).toBeGreaterThan(0)
    },
    30 * 60_000,
  )

  // The Overview's four requests as it sends them on load (its plant card included), recorded as one
  // outcome with each request's figures; a failed one is recorded, not thrown
  const overviewLoad = async (): Promise<Outcome> => {
    const sentAt = Date.now()
    const base = {
      name: 'overview',
      sentAt: new Date(sentAt).toISOString(),
      window: windowOf(sentAt),
    }
    try {
      const overview = await loadOverview(floor400())
      return { ...base, clientMs: overview.totalMs, ok: true, overview }
    } catch (error) {
      return { ...base, clientMs: Date.now() - sentAt, ok: false, error: String(error) }
    }
  }

  // GET /oee for one work center, over a named range or a from/to
  const oeeRangeOf =
    (user: Api, workCenterId: string, range: string): Send<unknown> =>
    headers =>
      user
        .with(headers ?? {})
        .get('performance', `/api/v1/oee?workCenterId=${workCenterId}&range=${range}`)
  const oeeFromTo =
    (user: Api, workCenterId: string, from: Date, to: () => Date): Send<unknown> =>
    headers =>
      oeeOf(user.with(headers ?? {}), workCenterId, from, to())

  // Two last30Days from two windows, and with the second a last7Days, the Live floor at 400, the
  // Overview's own requests and its chart switched to today (a history load), for the owner to see
  // whether the Overview waits behind long loads. Beside them, two GET /oee for the first work
  // center of the Live floor: its current shift, sent just before the Live floor so that its pass is
  // likely the one the Live floor shares, and a from/to from the previous shift's start to now, a
  // history load with a current part.
  const mixed = async () => {
    const oeeWorkCenter = history.workCenters[0]?.id as string
    await beforeBoundary(3000)
    const one = chart30('last30Days 1')
    await afterBoundary(1000)
    return Promise.all([
      one,
      chart30('last30Days 2'),
      send('last7Days', chartOf(floor400(), 'last7Days')),
      send('oee currentShift', oeeRangeOf(floor400(), oeeWorkCenter, 'currentShift'), 'oee.read'),
      send('live floor 400', workCentersOf(floor400(), `include=${LIVE_FLOOR}`)),
      overviewLoad(),
      send('overview chart today', chartOf(floor400(), 'today')),
      send(
        'oee from the previous shift to now',
        oeeFromTo(
          floor400(),
          oeeWorkCenter,
          new Date(shiftStartMs - SEEDED_SHIFT_MS),
          () => new Date(),
        ),
        'oee.read',
      ),
    ])
  }

  it(
    '(c) two last30Days, a last7Days and the Live floor at 400, cold, at once',
    async () => {
      const { outcomes } = await scenario('c', mixed)
      const live = outcomes.find(o => o.name === 'live floor 400') as Outcome
      expect(live.value as Row[]).toHaveLength(LARGEST)
    },
    30 * 60_000,
  )

  it(
    '(c) again while telemetry takes in the capacity suite load model',
    async () => {
      const { machines, counterTagIds } = await createIngestTags(admin)
      const ingesting = await startIngesting(machines)
      try {
        await sleep(INGEST_WARM_UP_SECONDS * 1000)
        const { outcomes } = await scenario('cIngesting', mixed)
        const live = outcomes.find(o => o.name === 'live floor 400') as Outcome
        expect(live.value as Row[]).toHaveLength(LARGEST)
      } finally {
        await ingesting.stop()
      }
      // Telemetry stored what was published: a counter's samples, one a second
      const client = await MongoClient.connect(inject('mongoUrl'))
      try {
        const stored = await client
          .db('e2e-telemetry')
          .collection(`tag_samples_${counterTagIds[0]}`)
          .countDocuments()
        results.ingestion = {
          machines: machines.length,
          messagesPerSecond: machines.length * INGEST_NODES.length,
          secondsPublished: ingesting.seconds.length,
          publishMs: stats(ingesting.seconds),
          firstCounterSamplesStored: stored,
        }
        expect(stored).toBeGreaterThan(ingesting.seconds.length * 0.9)
      } finally {
        await client.close()
      }
    },
    30 * 60_000,
  )

  it(
    'the plant’s 400 operators log in at once (Ruling 41)',
    async () => {
      type Created = { _id: string }
      const tag = Date.now().toString(36)
      const role = await admin.post<Created>('user', '/api/v1/roles', {
        name: `Burst operator ${tag}`,
        permissions: ['accessOperatorPanel'],
      })
      const operators = await inChunks(
        Array.from({ length: BURST_OPERATORS }, (_, k) => k),
        8,
        async k => {
          const email = `burst-${tag}-${k}@e2e.test`
          const created = await admin.post<Created>('user', '/api/v1/users', {
            username: `burst-${tag}-${k}`,
            name: 'Operator',
            surname: `Burst${k + 1}`,
            email,
            password: OPERATOR_PASSWORD,
            isActivated: true,
            roles: [role._id],
            workCenterIds: [],
          })
          return { id: created._id, email }
        },
      )
      const ids = operators.map(o => o.id)
      const userUrl = inject('urls').user

      // The call performance makes for the operators' names, here for the 400, timed from the host
      const names = async () => {
        const started = performance.now()
        try {
          await Api.internal().post('user', '/internal/v1/users/names:batch', { ids })
          return { ms: Math.round(performance.now() - started), ok: true }
        } catch (error) {
          return { ms: Math.round(performance.now() - started), ok: false, error: String(error) }
        }
      }
      const sequential = async (n: number) => {
        const out: number[] = []
        for (let i = 0; i < n; i++) out.push((await names()).ms)
        return out
      }
      const namesBefore = await sequential(20)

      let bursting = true
      const burstStart = Date.now()
      // Back to back while the burst runs: the names call, user-service's liveness (an answer that
      // needs nothing but its event loop) and the Live floor's operators section through performance
      const probe = async <T>(task: () => Promise<T>) => {
        const samples: Array<T & { atMs: number }> = []
        while (bursting) {
          const atMs = Date.now() - burstStart
          samples.push({ ...(await task()), atMs })
        }
        return samples
      }
      const namesProbe = probe(names)
      const liveProbe = probe(async () => {
        const started = performance.now()
        const res = await fetch(`${userUrl}/health/live`).catch(() => null)
        return { ms: Math.round(performance.now() - started), status: res?.status ?? 0 }
      })
      const floorProbe = probe(async () => {
        await dropNames()
        const outcome = await send('operators', workCentersOf(floor400(), 'include=operators'))
        const rows = (outcome.value as Row[] | undefined) ?? []
        return {
          ms: outcome.durationMs ?? outcome.clientMs,
          userCallMs: outcome.downstreamMaxMs?.user ?? null,
          rowsWithOperatorsError: rows.filter(r => r.errors.some(e => e.section === 'operators'))
            .length,
          ok: outcome.ok,
        }
      })

      const logins = await Promise.all(
        operators.map(async ({ email }) => {
          const startMs = Date.now() - burstStart
          const res = await fetch(`${userUrl}/api/v1/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email, password: OPERATOR_PASSWORD }),
          }).catch(() => null)
          return { startMs, endMs: Date.now() - burstStart, status: res?.status ?? 0 }
        }),
      )
      const clearedMs = Date.now() - burstStart
      await sleep(3000)
      bursting = false
      const [namesDuring, liveDuring, floorDuring] = await Promise.all([
        namesProbe,
        liveProbe,
        floorProbe,
      ])
      const namesAfter = await sequential(20)

      const during = namesDuring.filter(s => s.atMs < clearedMs)
      results.loginBurst = {
        operators: BURST_OPERATORS,
        loginStatuses: logins.reduce<Record<string, number>>((by, l) => {
          by[l.status] = (by[l.status] ?? 0) + 1
          return by
        }, {}),
        clearedMs,
        loginMs: stats(logins.map(l => l.endMs - l.startMs)),
        names: {
          before: stats(namesBefore),
          duringFirst: during[0] ?? null,
          duringPeak: during.reduce(
            (a, b) => (b.ms > a.ms ? b : a),
            during[0] ?? { ms: 0, atMs: 0 },
          ),
          duringLast: during.at(-1) ?? null,
          during: stats(during.map(s => s.ms)),
          after: stats(namesAfter),
          samples: namesDuring,
        },
        userLiveness: {
          peak: liveDuring.reduce((a, b) => (b.ms > a.ms ? b : a), liveDuring[0] ?? { ms: 0 }),
          during: stats(liveDuring.filter(s => s.atMs < clearedMs).map(s => s.ms)),
          samples: liveDuring,
        },
        liveFloorOperators: floorDuring,
      }
      expect(logins.every(l => l.status === 200)).toBe(true)
    },
    30 * 60_000,
  )
})
