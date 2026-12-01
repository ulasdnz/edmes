import '../../test/contract-setup.js'

import { publishEvent } from '@mes/events'
import type { Redis } from 'ioredis'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getShifts } from '../../lib/internal-api/shift.client.js'
import { getActivePhysicalIds } from '../../lib/internal-api/work-center.client.js'
import { closeRedis, initRedis } from '../../lib/redis.js'
import { testStreamRedis } from '../../test/contract-setup.js'
import { __test__ as subscribers } from '../subscribers.js'

// ── helper ─────────────────────────────────────────────────────────────────────

type StreamEntry = { type: string; data: Record<string, unknown>; timestamp: string }

async function readNextFromStream(
  redis: Redis,
  stream: string,
  after: string,
  timeoutMs = 3000,
): Promise<StreamEntry | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const results = await redis.xread('COUNT', 10, 'STREAMS', stream, after)
    if (results && results.length > 0) {
      const [, entries] = results[0]
      if (entries.length > 0) {
        const [, fields] = entries[0]
        const raw: Record<string, string> = {}
        for (let i = 0; i < fields.length; i += 2) {
          raw[fields[i]] = fields[i + 1]
        }
        return {
          type: raw.type ?? '',
          data: raw.data ? (JSON.parse(raw.data) as Record<string, unknown>) : {},
          timestamp: raw.timestamp ?? '',
        }
      }
    }
    await new Promise(r => setTimeout(r, 50))
  }
  return null
}

const STREAM = 'events.performance'

async function getLastId(redis: Redis, stream: string): Promise<string> {
  try {
    const info = await redis.xinfo('STREAM', stream)
    const arr = info as string[]
    const idx = arr.indexOf('last-generated-id')
    if (idx !== -1) return arr[idx + 1]
  } catch {
    // stream doesn't exist yet
  }
  return '0-0'
}

describe('events.performance — publishEvent shape', () => {
  it('planned_stop.created event carries workCenterId in payload', async () => {
    const wcId = 'aaaaaaaaaaaaaaaaaaaaaaaa'
    const plannedStopId = 'bbbbbbbbbbbbbbbbbbbbbbbb'
    const before = await getLastId(testStreamRedis, STREAM)

    await publishEvent(testStreamRedis, STREAM, 'planned_stop.created', {
      plannedStopId,
      workCenterId: wcId,
      traceId: '',
    })

    const entry = await readNextFromStream(testStreamRedis, STREAM, before)
    expect(entry).not.toBeNull()
    expect(entry!.type).toBe('planned_stop.created')
    expect(entry!.data.plannedStopId).toBe(plannedStopId)
    expect(entry!.data.workCenterId).toBe(wcId)
  })

  it('planned_stop.closed event carries workCenterId in payload', async () => {
    const wcId = 'cccccccccccccccccccccccc'
    const plannedStopId = 'dddddddddddddddddddddddd'
    const before = await getLastId(testStreamRedis, STREAM)

    await publishEvent(testStreamRedis, STREAM, 'planned_stop.closed', {
      plannedStopId,
      workCenterId: wcId,
      traceId: '',
    })

    const entry = await readNextFromStream(testStreamRedis, STREAM, before)
    expect(entry).not.toBeNull()
    expect(entry!.type).toBe('planned_stop.closed')
    expect(entry!.data.workCenterId).toBe(wcId)
  })

  it('unplanned_stop.opened event carries workCenterId in payload', async () => {
    const wcId = 'eeeeeeeeeeeeeeeeeeeeeeee'
    const unplannedStopId = 'ffffffffffffffffffffff01'
    const before = await getLastId(testStreamRedis, STREAM)

    await publishEvent(testStreamRedis, STREAM, 'unplanned_stop.opened', {
      unplannedStopId,
      workCenterId: wcId,
      traceId: '',
    })

    const entry = await readNextFromStream(testStreamRedis, STREAM, before)
    expect(entry).not.toBeNull()
    expect(entry!.type).toBe('unplanned_stop.opened')
    expect(entry!.data.workCenterId).toBe(wcId)
  })

  it('unplanned_stop.closed event carries workCenterId in payload', async () => {
    const wcId = 'eeeeeeeeeeeeeeeeeeeeeeee'
    const unplannedStopId = 'ffffffffffffffffffffffff'
    const before = await getLastId(testStreamRedis, STREAM)

    await publishEvent(testStreamRedis, STREAM, 'unplanned_stop.closed', {
      unplannedStopId,
      workCenterId: wcId,
      traceId: '',
    })

    const entry = await readNextFromStream(testStreamRedis, STREAM, before)
    expect(entry).not.toBeNull()
    expect(entry!.type).toBe('unplanned_stop.closed')
    expect(entry!.data.workCenterId).toBe(wcId)
  })

  it('all events have a traceId field in the parsed data', async () => {
    const before = await getLastId(testStreamRedis, STREAM)

    await publishEvent(testStreamRedis, STREAM, 'reason.created', {
      reasonId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      traceId: 'test-trace-123',
    })

    const entry = await readNextFromStream(testStreamRedis, STREAM, before)
    expect(entry).not.toBeNull()
    expect(entry!.data.traceId).toBe('test-trace-123')
  })
})

// ── Shift and work-center id cache invalidation (real Redis, work-center stubbed at fetch) ─────────

type EventHandler = (data: unknown, type: string) => Promise<unknown>
const workCenterHandlers = subscribers.streams['events.work_center'] as Record<string, EventHandler>

// What the stream consumer does: the handler of the type, else the catch-all
const deliver = (type: string, data: Record<string, unknown>) => {
  const handler = workCenterHandlers[type] ?? workCenterHandlers['*']
  if (!handler) throw new Error(`no handler for ${type}`)
  return handler(data, type)
}

describe('shift and work-center id cache invalidation', () => {
  const [a, b] = ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb']
  const fetchMock = vi.fn()

  const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) })
  const runningShift = () => {
    const now = Date.now()
    const occurrence = (from: number, to: number) => ({
      shiftId: 'ffffffffffffffffffffffff',
      name: 'Morning',
      startedAt: new Date(from).toISOString(),
      endsAt: new Date(to).toISOString(),
    })
    return {
      current: occurrence(now - 3_600_000, now + 3 * 3_600_000),
      previous: occurrence(now - 12 * 3_600_000, now - 3_600_000),
    }
  }

  beforeAll(async () => {
    await initRedis()
  })

  afterAll(async () => {
    await closeRedis()
  })

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/work-centers/shifts:batch')) {
        const ids = (JSON.parse(String(init?.body)) as { workCenterIds: string[] }).workCenterIds
        return answer(Object.fromEntries(ids.map(id => [id, runningShift()])))
      }
      if (url.endsWith('/work-centers/active-physical')) return answer([a, b])
      // The work center read of syncWorkCenter
      return answer({ _id: a, type: 'physical', status: 'active' })
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const shiftCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).includes('shifts:batch'))
  const askedIds = (call: unknown[]) =>
    (JSON.parse(String((call[1] as RequestInit).body)) as { workCenterIds: string[] }).workCenterIds

  it('[HIGH] work_center.schedule.changed deletes shift:v1:{workCenterId}; the next getShifts for it misses', async () => {
    await getShifts([a, b], new Date())
    expect(shiftCalls()).toHaveLength(1)

    await deliver('work_center.schedule.changed', { workCenterId: a })
    await getShifts([a, b], new Date())

    expect(shiftCalls()).toHaveLength(2)
    expect(askedIds(shiftCalls()[1] as unknown[])).toEqual([a])
  })

  it('[HIGH] work_center.updated deletes shift:v1:{workCenterId}, because its default shifts feed the schedule', async () => {
    await getShifts([a, b], new Date())

    await deliver('work_center.updated', { workCenterId: a })
    await getShifts([a, b], new Date())

    expect(shiftCalls()).toHaveLength(2)
    expect(askedIds(shiftCalls()[1] as unknown[])).toEqual([a])
  })

  it.each([
    'work_center.shift.updated',
    'work_center.shift.deleted',
  ])('[HIGH] %s deletes every shift:v1:* entry; the next read misses', async type => {
    await getShifts([a, b], new Date())

    await deliver(type, { shiftId: 'cccccccccccccccccccccccc' })
    await getShifts([a, b], new Date())

    expect(shiftCalls()).toHaveLength(2)
    expect(askedIds(shiftCalls()[1] as unknown[]).sort()).toEqual([a, b])
  })

  it.each([
    ['work_center.created', { workCenterId: a }],
    ['work_center.updated', { workCenterId: a }],
    ['work_center.archived', { workCenterId: a }],
    ['work_center.reactivated', { workCenterId: a }],
    ['work_center.deleted', { workCenterId: a }],
    ['work_center.metric_composition.changed', { workCenterId: a }],
    ['work_center.hierarchy.changed', { workCenterId: a }],
    ['work_center.schedule.changed', { workCenterId: a }],
    ['work_center.shift.created', { shiftId: 'cccccccccccccccccccccccc' }],
    ['work_center.shift.updated', { shiftId: 'cccccccccccccccccccccccc' }],
    ['work_center.shift.deleted', { shiftId: 'cccccccccccccccccccccccc' }],
    ['work_center.operator.checked_in', { workCenterId: a }],
  ])('%s deletes wc-ids:v1:active-physical; the next getActivePhysicalIds misses', async (type, data) => {
    const idCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/work-centers/active-physical'))
    await getActivePhysicalIds()
    await getActivePhysicalIds()
    expect(idCalls()).toHaveLength(1)

    await deliver(type, data)
    await getActivePhysicalIds()

    expect(idCalls()).toHaveLength(2)
  })
})
