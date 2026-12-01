import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApiClient } from '@mes/api-client'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { Server } from 'socket.io'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRealtimeClient, invalidationMap } from '../../realtime'
import { type Section, workCentersOptions } from './monitoring'
import { createMonitoringPatcher, PATCH_EVENTS } from './monitoring-patcher'
import type { WorkCenterEntry } from './monitoring-types'

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// Polls without moving fake timers, so a time read while waiting is the fake clock's own
async function until(check: () => boolean) {
  const end = vi.getRealSystemTime() + 5000
  while (!check()) {
    if (vi.getRealSystemTime() > end) throw new Error('the condition never held')
    await new Promise(resolve => setImmediate(resolve))
  }
}

const THROTTLE_MS = 300
// Node may fire a timer a millisecond before Date.now says it is due
const TIMER_SLACK_MS = 10
const LIVE_FLOOR: Section[] = ['state', 'job', 'production', 'oee', 'operators']
const OVERVIEW_ROWS: Section[] = [
  'shift',
  'job',
  'production',
  'oee',
  'oeePrevious',
  'timeline',
  'operators',
  'signal',
]

function job(jobOrderId: string, startTime = '2026-12-01T07:00:00.000Z') {
  return {
    jobOrderId,
    code: jobOrderId.toUpperCase(),
    productId: 'p1',
    productCode: 'P1',
    productName: 'Bolt',
    uom: 'pcs',
    targetQuantity: 500,
    plannedStartAt: null,
    dueAt: null,
    startTime,
  }
}

function workCenter(id: string): WorkCenterEntry {
  return {
    workCenterId: id,
    code: id.toUpperCase(),
    name: `Work center ${id}`,
    state: {
      value: 'running',
      since: '2026-12-01T07:00:00.000Z',
      asOf: '2026-12-01T07:40:00.000Z',
    },
    shift: {
      shiftId: 's1',
      name: 'Morning',
      startedAt: '2026-12-01T06:00:00.000Z',
      endsAt: '2026-12-01T14:00:00.000Z',
    },
    job: job(`j-${id}`),
    production: {
      produced: 120,
      good: 118,
      scrap: 2,
      adjustments: 0,
      expected: 130,
      plannedSeconds: 6000,
      jobProduced: 40,
      pace: 'behind',
      speed: null,
      asOf: '2026-12-01T07:40:00.000Z',
    },
    stops: { unplanned: null, planned: null },
    operators: [],
    oee: {
      status: 'ok',
      oee: 0.71,
      availability: 0.84,
      productivity: 0.88,
      quality: 0.96,
      asOf: '2026-12-01T07:40:00.000Z',
    },
    oeePrevious: null,
    timeline: [],
    signal: 'receiving',
    errors: [],
  }
}

const stopped = {
  value: 'unplanned_stop',
  since: '2026-12-01T07:41:00.000Z',
  asOf: '2026-12-01T07:41:00.000Z',
} as const
const openStop = {
  unplanned: {
    unplannedStopId: 'u1',
    reasonId: null,
    reasonName: null,
    source: 'run_mode',
    startAt: '2026-12-01T07:41:00.000Z',
  },
  planned: null,
} as const

interface Asked {
  include: string | null
  workCenterIds: string | null
  at: number
}

// The monitoring API: answers the asked sections of the asked work centers from `world` as it is
// when the request arrives, and records every request
async function startApi() {
  const world = new Map(['a', 'b', 'c'].map(id => [id, workCenter(id)]))
  const asked: Asked[] = []
  let held: Promise<void> | undefined
  let failures = { count: 0, status: 503 }
  const http = createServer((req, res) => {
    req.resume()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const include = url.searchParams.get('include')
    const workCenterIds = url.searchParams.get('workCenterIds')
    asked.push({ include, workCenterIds, at: Date.now() })
    res.setHeader('content-type', 'application/json')
    if (url.pathname !== '/api/v1/monitoring/work-centers') {
      res.statusCode = 404
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'not_found' } }))
      return
    }
    if (failures.count > 0) {
      failures.count--
      res.statusCode = failures.status
      res.end(JSON.stringify({ error: { code: 'monitoring.unavailable', message: 'down' } }))
      return
    }
    const sections = (include ?? '').split(',').filter(Boolean)
    const ids = workCenterIds === null ? [...world.keys()] : workCenterIds.split(',')
    const body = JSON.stringify({
      data: ids.flatMap(id => {
        const entry = world.get(id)
        if (!entry) return []
        const picked: Record<string, unknown> = {
          workCenterId: entry.workCenterId,
          code: entry.code,
          name: entry.name,
        }
        for (const section of sections) picked[section] = entry[section as Section]
        picked.errors = entry.errors.filter(error => sections.includes(error.section))
        return [picked]
      }),
      meta: { serverTime: '2026-12-01T07:40:00.000Z', shifts: null },
    })
    const gate = held
    held = undefined
    if (gate) void gate.then(() => res.end(body))
    else res.end(body)
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise(resolve => {
        http.closeAllConnections()
        http.close(resolve)
      }),
  )
  const api = createApiClient({
    baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`,
    getToken: () => 'tkn',
    getLocale: () => 'en',
    onUnauthorized: () => {},
  })
  return {
    api,
    asked,
    change(id: string, sections: Partial<WorkCenterEntry>) {
      const entry = world.get(id)
      if (entry) world.set(id, { ...entry, ...sections })
    },
    remove(id: string) {
      world.delete(id)
    },
    // The next request is answered, from the world as it is now, once `release` is called
    hold() {
      let release = () => {}
      held = new Promise(resolve => {
        release = resolve
      })
      cleanups.push(() => release())
      return () => release()
    },
    failNext(count: number, status = 503) {
      failures = { count, status }
    },
  }
}

async function setup(
  options: Partial<Omit<Parameters<typeof createMonitoringPatcher>[0], 'api'>> = {},
) {
  const backend = await startApi()
  const http = createServer()
  const io = new Server(http, { transports: ['websocket'] })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => io.close())
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const realtime = createRealtimeClient({
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    getToken: () => 'tkn',
    queryClient,
    invalidation: invalidationMap,
    onUnauthenticated: () => {},
  })
  const patcher = createMonitoringPatcher({
    api: backend.api,
    queryClient,
    realtime,
    throttleMs: THROTTLE_MS,
    ...options,
  })
  const delivered: string[] = []
  for (const type of PATCH_EVENTS) realtime.on(type, () => delivered.push(type))
  cleanups.push(() => {
    patcher.stop()
    realtime.stop()
    queryClient.clear()
  })
  realtime.start()
  await vi.waitFor(() => expect(realtime.getStatus()).toBe('live'))

  function list(include: Section[], workCenterIds?: string[]) {
    const options = workCentersOptions(backend.api, { include, workCenterIds }, { timer: false })
    const observer = new QueryObserver(queryClient, options)
    const leave = observer.subscribe(() => {})
    cleanups.push(leave)
    return {
      observer,
      leave,
      key: options.queryKey,
      data: () =>
        queryClient.getQueryData<{ data: WorkCenterEntry[] }>(options.queryKey)?.data ?? [],
    }
  }

  // A list on screen, loaded; the requests of the load are forgotten
  async function loaded(include: Section[], workCenterIds?: string[]) {
    const observed = list(include, workCenterIds)
    await vi.waitFor(() => expect(observed.data()).not.toHaveLength(0))
    backend.asked.length = 0
    return observed
  }

  return {
    ...backend,
    queryClient,
    patcher,
    delivered,
    list,
    loaded,
    emit: (type: string, payload: Record<string, unknown>) => io.emit(type, payload),
  }
}

const query = ({ include, workCenterIds }: Asked) => ({ include, workCenterIds })

describe('monitoring patcher', () => {
  it('listens to the events that change a cheap section', () => {
    expect(PATCH_EVENTS).toEqual([
      'job_order.created',
      'job_order.updated',
      'job_order.started',
      'job_order.ended',
      'job_order.deleted',
      'unplanned_stop.opened',
      'unplanned_stop.updated',
      'unplanned_stop.closed',
      'unplanned_stop.converted',
      'planned_stop.created',
      'planned_stop.updated',
      'planned_stop.started',
      'planned_stop.closed',
      'planned_stop.cancelled',
      'planned_stop.deleted',
      'work_center.operator.checked_in',
      'work_center.operator.checked_out',
    ])
  })

  it("reads the event's work center for the list's cheap sections and changes only them", async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    const before = overview.data()
    env.change('b', { state: stopped, stops: openStop })
    // a change no event announced: the patch must not carry it
    env.change('a', { state: { ...stopped, value: 'idle' } })
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'b' })
    await vi.waitFor(() => expect(overview.data()[1]?.state).toEqual(stopped))
    expect(env.asked.map(query)).toEqual([{ include: 'state,stops', workCenterIds: 'b' }])
    expect(overview.data()).toEqual([
      before[0],
      { ...before[1], state: stopped, stops: openStop },
      before[2],
    ])
    // the entries no event touched are the same objects, so a memoised row does not render again
    expect(overview.data()[0]).toBe(before[0])
    expect(overview.data()[2]).toBe(before[2])
  })

  it('patches the Live floor list with state, job and operators only', async () => {
    const env = await setup()
    const floor = await env.loaded(LIVE_FLOOR)
    const operators = [{ operatorId: 'o1', name: 'Ada', checkedInAt: '2026-12-01T07:41:00.000Z' }]
    env.change('a', { operators })
    env.emit('work_center.operator.checked_in', { workCenterId: 'a', operatorId: 'o1' })
    await vi.waitFor(() => expect(floor.data()[0]?.operators).toEqual(operators))
    expect(env.asked.map(query)).toEqual([{ include: 'state,job,operators', workCenterIds: 'a' }])
  })

  it('reads at once for the first event and once for the rest at the end of the window', async () => {
    // a window long enough that "at once" holds on a loaded machine
    const windowMs = 1000
    const env = await setup({ throttleMs: windowMs })
    await env.loaded(['state', 'stops'])
    const sentAt = Date.now()
    for (const id of ['a', 'b', 'c', 'a', 'b']) {
      env.emit('unplanned_stop.updated', { unplannedStopId: `u-${id}`, workCenterId: id })
    }
    await vi.waitFor(() => expect(env.asked).toHaveLength(2), { timeout: 3000 })
    expect(env.asked.map(query)).toEqual([
      { include: 'state,stops', workCenterIds: 'a' },
      { include: 'state,stops', workCenterIds: 'a,b,c' },
    ])
    expect((env.asked[0]?.at ?? 0) - sentAt).toBeLessThan(windowMs)
    expect((env.asked[1]?.at ?? 0) - sentAt).toBeGreaterThanOrEqual(windowMs - TIMER_SLACK_MS)
    await sleep(windowMs + 200)
    expect(env.asked).toHaveLength(2)
  })

  it('reads nothing for a work center no list on screen holds, or an event naming none', async () => {
    const env = await setup()
    await env.loaded(['state', 'stops'], ['a', 'b'])
    // cached, but no longer on screen
    await env.queryClient.fetchQuery(
      workCentersOptions(
        env.api,
        { include: ['state', 'stops'], workCenterIds: ['c'] },
        {
          timer: false,
        },
      ),
    )
    env.asked.length = 0
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'c' })
    env.emit('planned_stop.created', { plannedStopId: 'p1' })
    await vi.waitFor(() => expect(env.delivered).toHaveLength(2))
    await sleep(THROTTLE_MS)
    expect(env.asked).toEqual([])
  })

  it('leaves a list with no cheap section alone', async () => {
    const env = await setup()
    const figures = await env.loaded(['production', 'oee'])
    const before = figures.data()
    env.change('a', { job: job('j-new'), production: null })
    env.emit('job_order.started', { jobOrderId: 'j-new', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.delivered).toEqual(['job_order.started']))
    await sleep(THROTTLE_MS)
    expect(env.asked).toEqual([])
    expect(figures.data()).toEqual(before)
  })

  it('waits for a full read in flight, then reads, so the older full answer cannot win', async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    const release = env.hold()
    void overview.observer.refetch()
    await vi.waitFor(() => expect(env.asked).toHaveLength(1))
    // the held full answer was taken before this change
    env.change('a', { state: stopped, stops: openStop })
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.delivered).toHaveLength(1))
    await sleep(THROTTLE_MS / 2)
    expect(env.asked).toHaveLength(1)
    release()
    await vi.waitFor(() => expect(env.asked).toHaveLength(2))
    expect(query(env.asked[1] as Asked)).toEqual({ include: 'state,stops', workCenterIds: 'a' })
    await vi.waitFor(() => expect(overview.data()[0]?.state).toEqual(stopped))
    await sleep(THROTTLE_MS / 2)
    expect(overview.data()[0]?.state).toEqual(stopped)
  })

  it("waits for a list's first load in flight, then reads the ids it holds", async () => {
    const env = await setup()
    const release = env.hold()
    const overview = env.list(['state', 'stops'])
    await vi.waitFor(() => expect(env.asked).toHaveLength(1))
    env.change('a', { state: stopped, stops: openStop })
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.delivered).toHaveLength(1))
    await sleep(THROTTLE_MS / 2)
    expect(env.asked).toHaveLength(1)
    release()
    await vi.waitFor(() => expect(overview.data()[0]?.state).toEqual(stopped))
    expect(env.asked.map(query)).toEqual([
      { include: 'state,stops', workCenterIds: null },
      { include: 'state,stops', workCenterIds: 'a' },
    ])
  })

  it('removes from the list an asked work center the answer leaves out', async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    env.remove('b')
    env.emit('unplanned_stop.closed', { unplannedStopId: 'u1', workCenterId: 'b' })
    await vi.waitFor(() =>
      expect(overview.data().map(entry => entry.workCenterId)).toEqual(['a', 'c']),
    )
    expect(env.asked.map(query)).toEqual([{ include: 'state,stops', workCenterIds: 'b' }])
  })

  it('drops the figures of a new job at once and reads them at the next pass boundary', async () => {
    const env = await setup({ now: () => Date.now(), passBoundaryDelayMs: 1000 })
    const floor = await env.loaded(LIVE_FLOOR)
    const before = floor.data()
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldClearNativeTimers: true,
    })
    vi.setSystemTime(new Date('2026-12-01T07:42:11.000Z'))
    const started = job('j-new', '2026-12-01T07:42:11.000Z')
    const production = {
      ...workCenter('a').production,
      jobProduced: 0,
      asOf: '2026-12-01T07:42:30.000Z',
    } as WorkCenterEntry['production']
    const oee = {
      ...workCenter('a').oee,
      oee: 0.69,
      asOf: '2026-12-01T07:42:30.000Z',
    } as WorkCenterEntry['oee']
    env.change('a', { job: started, production, oee })
    env.emit('job_order.started', { jobOrderId: 'j-new', workCenterId: 'a' })

    await vi.waitFor(() => expect(floor.data()[0]?.job).toEqual(started))
    expect(floor.data()[0]).not.toHaveProperty('production')
    expect(floor.data()[0]).not.toHaveProperty('oee')
    expect(floor.data()[1]).toEqual(before[1])
    expect(env.asked.map(query)).toEqual([{ include: 'state,job,operators', workCenterIds: 'a' }])

    await vi.advanceTimersByTimeAsync(Date.parse('2026-12-01T07:42:30.999Z') - Date.now())
    const quiet = vi.getRealSystemTime() + 100
    await until(() => vi.getRealSystemTime() > quiet)
    expect(env.asked).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => env.asked.length === 2)
    expect(env.asked[1]).toEqual({
      include: 'production,oee',
      workCenterIds: 'a',
      at: Date.parse('2026-12-01T07:42:31.000Z'),
    })
    await until(() => floor.data()[0]?.production !== undefined)
    expect(floor.data()[0]).toEqual({ ...before[0], job: started, production, oee })
  })

  it('keeps the figures when the job ends and reads nothing more', async () => {
    // a read wrongly scheduled for the next boundary would be due 70 ms after the event
    const env = await setup({
      now: () => Date.parse('2026-12-01T07:42:29.950Z'),
      passBoundaryDelayMs: 20,
    })
    const floor = await env.loaded(LIVE_FLOOR)
    const before = floor.data()
    env.change('a', { job: null })
    env.emit('job_order.ended', { jobOrderId: 'j-a', workCenterId: 'a' })
    await vi.waitFor(() => expect(floor.data()[0]?.job).toBeNull())
    await sleep(THROTTLE_MS)
    expect(env.asked.map(query)).toEqual([{ include: 'state,job,operators', workCenterIds: 'a' }])
    expect(floor.data()).toEqual([{ ...before[0], job: null }, before[1], before[2]])
  })

  it('reads once per group of patch sections and merges each answer into its own lists', async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    const urgent = env.list(['state', 'stops'], ['a', 'b'])
    const rows = env.list(OVERVIEW_ROWS, ['a', 'b'])
    await vi.waitFor(() => {
      expect(urgent.data()).toHaveLength(2)
      expect(rows.data()).toHaveLength(2)
    })
    env.asked.length = 0
    const rowsBefore = rows.data()
    env.change('a', { state: stopped, stops: openStop, signal: 'not_receiving' })
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => {
      expect(overview.data()[0]?.state).toEqual(stopped)
      expect(urgent.data()[0]?.state).toEqual(stopped)
      expect(rows.data()[0]?.signal).toBe('not_receiving')
    })
    await sleep(THROTTLE_MS)
    expect(
      env.asked.map(query).sort((x, y) => String(x.include).localeCompare(String(y.include))),
    ).toEqual([
      { include: 'shift,job,operators,signal', workCenterIds: 'a' },
      { include: 'state,stops', workCenterIds: 'a' },
    ])
    expect(rows.data()).toEqual([{ ...rowsBefore[0], signal: 'not_receiving' }, rowsBefore[1]])
    expect(overview.data()[0]?.stops).toEqual(openStop)
  })

  it('backs off while the service answers 503, up to the cap, and starts over after a success', async () => {
    const env = await setup({ throttleMs: 100, retryMaxMs: 400 })
    const overview = await env.loaded(['state', 'stops'])
    env.failNext(5)
    env.change('a', { state: stopped, stops: openStop })
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(overview.data()[0]?.state).toEqual(stopped), { timeout: 5000 })
    expect(env.asked.map(query)).toEqual(
      Array(6).fill({ include: 'state,stops', workCenterIds: 'a' }),
    )
    // each wait runs from the failure, so the gap between two requests is at least the wait
    const gaps = env.asked.slice(1).map((asked, i) => asked.at - (env.asked[i]?.at ?? 0))
    const waits = [100, 200, 400, 400, 400]
    waits.forEach((wait, i) => {
      expect(gaps[i]).toBeGreaterThanOrEqual(wait - TIMER_SLACK_MS)
    })
    // capped: without the cap the last two would wait 800 and 1600 ms
    expect(gaps[3]).toBeLessThan(800)
    expect(gaps[4]).toBeLessThan(800)

    // after the success the waits start over from the window
    env.failNext(1)
    env.change('a', { state: workCenter('a').state, stops: workCenter('a').stops })
    env.emit('unplanned_stop.closed', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(overview.data()[0]?.state?.value).toBe('running'))
    expect(env.asked).toHaveLength(8)
    const restart = (env.asked[7]?.at ?? 0) - (env.asked[6]?.at ?? 0)
    expect(restart).toBeGreaterThanOrEqual(100 - TIMER_SLACK_MS)
    expect(restart).toBeLessThan(400)
  })

  it('does not retry a read that timed out, and reads afresh for a later event', async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    // these reads' own deadline is 45 s: the same abort, sooner
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (request: Request) =>
      realFetch(
        new Request(request, {
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(100)]),
        }),
      ),
    )
    env.hold()
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.asked).toHaveLength(1))
    await sleep(100 + THROTTLE_MS * 3)
    expect(env.asked).toHaveLength(1)

    // the timed-out read let its id go: this event is not held behind it
    env.change('a', { state: stopped, stops: openStop })
    env.emit('unplanned_stop.updated', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(overview.data()[0]?.state).toEqual(stopped))
    expect(env.asked.map(query)).toEqual([
      { include: 'state,stops', workCenterIds: 'a' },
      { include: 'state,stops', workCenterIds: 'a' },
    ])
  })

  it('does not retry a read the server failed with 500, and reads afresh for a later event', async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    env.failNext(1, 500)
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.asked).toHaveLength(1))
    await sleep(THROTTLE_MS * 3)
    expect(env.asked).toHaveLength(1)

    env.change('a', { state: stopped, stops: openStop })
    env.emit('unplanned_stop.updated', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(overview.data()[0]?.state).toEqual(stopped))
    expect(env.asked.map(query)).toEqual([
      { include: 'state,stops', workCenterIds: 'a' },
      { include: 'state,stops', workCenterIds: 'a' },
    ])
  })

  it('reads the figures at the next pass boundary when a full answer brings a newer job', async () => {
    const env = await setup({ now: () => Date.now(), passBoundaryDelayMs: 1000 })
    const floor = await env.loaded(LIVE_FLOOR)
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldClearNativeTimers: true,
    })
    vi.setSystemTime(new Date('2026-12-01T07:42:21.000Z'))
    // the figures stay those of the pass before the job started (asOf 07:40:00)
    const started = job('j-new', '2026-12-01T07:42:11.000Z')
    env.change('a', { job: started })
    await floor.observer.refetch()
    expect(floor.data()[0]?.job).toEqual(started)
    expect(env.asked.map(query)).toEqual([
      { include: 'state,job,production,operators,oee', workCenterIds: null },
    ])
    const production = {
      ...workCenter('a').production,
      jobProduced: 0,
      asOf: '2026-12-01T07:42:30.000Z',
    } as WorkCenterEntry['production']
    env.change('a', { production })

    await vi.advanceTimersByTimeAsync(Date.parse('2026-12-01T07:42:30.999Z') - Date.now())
    const quiet = vi.getRealSystemTime() + 100
    await until(() => vi.getRealSystemTime() > quiet)
    expect(env.asked).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => env.asked.length === 2)
    expect(env.asked[1]).toEqual({
      include: 'production,oee',
      workCenterIds: 'a',
      at: Date.parse('2026-12-01T07:42:31.000Z'),
    })
    await until(() => floor.data()[0]?.production?.asOf === '2026-12-01T07:42:30.000Z')

    // the figures are current now: no read at the boundary after
    await vi.advanceTimersByTimeAsync(60_000)
    const after = vi.getRealSystemTime() + 100
    await until(() => vi.getRealSystemTime() > after)
    expect(env.asked).toHaveLength(2)
  })

  it('schedules nothing for stale figures in a list not on screen', async () => {
    // a read wrongly scheduled for the next boundary would be due 70 ms after the answer
    const env = await setup({
      now: () => Date.parse('2026-12-01T07:42:29.950Z'),
      passBoundaryDelayMs: 20,
    })
    env.change('a', { job: job('j-new', '2026-12-01T07:42:11.000Z') })
    await env.queryClient.fetchQuery(
      workCentersOptions(env.api, { include: LIVE_FLOOR, workCenterIds: ['a'] }, { timer: false }),
    )
    await sleep(THROTTLE_MS)
    expect(env.asked.map(query)).toEqual([
      { include: 'state,job,production,operators,oee', workCenterIds: 'a' },
    ])
  })

  it('schedules nothing when a full answer brings figures newer than the job', async () => {
    // a read wrongly scheduled for the next boundary would be due 70 ms after the answer
    const env = await setup({
      now: () => Date.parse('2026-12-01T07:42:29.950Z'),
      passBoundaryDelayMs: 20,
    })
    const floor = await env.loaded(LIVE_FLOOR)
    const started = job('j-new', '2026-12-01T07:41:50.000Z')
    env.change('a', {
      job: started,
      production: {
        ...workCenter('a').production,
        asOf: '2026-12-01T07:42:00.000Z',
      } as WorkCenterEntry['production'],
    })
    await floor.observer.refetch()
    expect(floor.data()[0]?.job).toEqual(started)
    await sleep(THROTTLE_MS)
    expect(env.asked.map(query)).toEqual([
      { include: 'state,job,production,operators,oee', workCenterIds: null },
    ])
  })

  it('reads nothing for a list that left the screen while its read waited', async () => {
    const env = await setup()
    const overview = await env.loaded(['state', 'stops'])
    env.hold()
    void overview.observer.refetch()
    await vi.waitFor(() => expect(env.asked).toHaveLength(1))
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.delivered).toHaveLength(1))
    // leaving the screen cancels the full read, which ends the wait
    overview.leave()
    await vi.waitFor(() =>
      expect(env.queryClient.getQueryState(overview.key)?.fetchStatus).toBe('idle'),
    )
    await sleep(THROTTLE_MS)
    expect(env.asked.map(query)).toEqual([{ include: 'state,stops', workCenterIds: null }])
  })

  it('reads nothing once stopped', async () => {
    const env = await setup()
    await env.loaded(['state', 'stops'])
    env.patcher.stop()
    env.emit('unplanned_stop.opened', { unplannedStopId: 'u1', workCenterId: 'a' })
    await vi.waitFor(() => expect(env.delivered).toHaveLength(1))
    await sleep(THROTTLE_MS)
    expect(env.asked).toEqual([])
  })
})
