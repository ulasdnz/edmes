import { profileOperations } from '@mes/testing'
import type mongoose from 'mongoose'
import { Types } from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The reason-name map is cached on a real Redis. Performance builds its clients from REDIS_URL
// when their module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

vi.mock('../../jobs/events.js', () => ({
  emit: vi.fn(),
  emitReasonCreated: vi.fn(),
  emitReasonUpdated: vi.fn(),
  emitReasonDeleted: vi.fn(),
}))

import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { type IPlannedStop, PlannedStop } from '../planned-stop/planned-stop.model.js'
import { Reason } from '../reason/reason.model.js'
import * as reasonService from '../reason/reason.service.js'
import { type IUnplannedStop, UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'
import {
  findMonitoringStops,
  lastPlannedEndPipeline,
  lastUnplannedEndPipeline,
} from './stops.repository.js'

const actor = new Types.ObjectId()
let seq = 0

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  await redisClient.flushall()
})

const seedReason = (name = `Reason ${++seq}`) =>
  Reason.create({
    code: `R-${++seq}`,
    name,
    usages: ['unplanned_stop', 'planned_stop'],
    createdBy: actor,
  })

const unplannedStop = (
  workCenterId: Types.ObjectId,
  extra: Partial<IUnplannedStop> = {},
): Partial<IUnplannedStop> => ({
  workCenterId,
  source: 'manual',
  startAt: new Date('2026-11-23T05:00:00.000Z'),
  ...extra,
})

const plannedStop = (
  workCenterId: Types.ObjectId,
  reasonId: Types.ObjectId,
  extra: Partial<IPlannedStop> = {},
): Partial<IPlannedStop> => ({
  workCenterId,
  reasonId,
  plannedOwnerId: actor,
  source: 'manual',
  startMode: 'manual',
  status: 'closed',
  plannedStartAt: new Date('2026-11-23T04:00:00.000Z'),
  plannedEndAt: new Date('2026-11-23T04:30:00.000Z'),
  ...extra,
})

const hex = (id: Types.ObjectId) => id.toHexString()

describe('findMonitoringStops', () => {
  it('answers the open unplanned stop with its reason name', async () => {
    const reason = await seedReason('Material jam')
    const wc = new Types.ObjectId()
    const startAt = new Date('2026-11-23T06:15:00.000Z')
    const stop = await UnplannedStop.create(
      unplannedStop(wc, { source: 'run_mode', reasonId: reason._id, startAt }),
    )

    const result = await findMonitoringStops([hex(wc)])

    expect(result[hex(wc)]).toEqual({
      unplanned: {
        unplannedStopId: stop.id,
        reasonId: reason.id,
        reasonName: 'Material jam',
        source: 'run_mode',
        startAt,
      },
      planned: null,
      lastStopEndedAt: null,
    })
  })

  it('answers the active planned stop with its reason name, start and planned end', async () => {
    const reason = await seedReason('Break')
    const wc = new Types.ObjectId()
    const actualStartAt = new Date('2026-11-23T07:00:00.000Z')
    const plannedEndAt = new Date('2026-11-23T07:30:00.000Z')
    const stop = await PlannedStop.create(
      plannedStop(wc, reason._id, {
        source: 'scheduled',
        status: 'active',
        plannedStartAt: new Date('2026-11-23T06:59:00.000Z'),
        plannedEndAt,
        actualStartAt,
      }),
    )

    const result = await findMonitoringStops([hex(wc)])

    expect(result[hex(wc)]?.planned).toEqual({
      plannedStopId: stop.id,
      reasonId: reason.id,
      reasonName: 'Break',
      source: 'scheduled',
      startedAt: actualStartAt,
      plannedEndAt,
    })
    expect(result[hex(wc)]?.unplanned).toBeNull()
  })

  it('answers an unplanned stop without a reason with null reasonId and reasonName', async () => {
    const wc = new Types.ObjectId()
    await UnplannedStop.create(unplannedStop(wc))

    const open = (await findMonitoringStops([hex(wc)]))[hex(wc)]?.unplanned

    expect(open).toMatchObject({ reasonId: null, reasonName: null, source: 'manual' })
  })

  it('answers a null reason name for a reason that no longer exists', async () => {
    const wc = new Types.ObjectId()
    await UnplannedStop.create(unplannedStop(wc, { reasonId: new Types.ObjectId() }))

    const open = (await findMonitoringStops([hex(wc)]))[hex(wc)]?.unplanned

    expect(open?.reasonId).toEqual(expect.any(String))
    expect(open?.reasonName).toBeNull()
  })

  it('answers the latest end of either kind, and null for a work center that never had a stop', async () => {
    const reason = await seedReason()
    const [a, b, c, none] = [1, 2, 3, 4].map(() => new Types.ObjectId())
    const early = new Date('2026-11-23T03:00:00.000Z')
    const late = new Date('2026-11-23T05:30:00.000Z')
    // a: the planned stop ended last; b: the unplanned one; c: only an unplanned one
    await UnplannedStop.create(
      unplannedStop(a, { startAt: new Date('2026-11-23T02:00:00.000Z'), endAt: early }),
    )
    await PlannedStop.create(plannedStop(a, reason._id, { actualEndAt: late }))
    await UnplannedStop.create(
      unplannedStop(b, { startAt: new Date('2026-11-23T04:00:00.000Z'), endAt: late }),
    )
    await PlannedStop.create(plannedStop(b, reason._id, { actualEndAt: early }))
    await UnplannedStop.create(unplannedStop(c, { endAt: early }))

    const result = await findMonitoringStops([hex(a), hex(b), hex(c), hex(none)])

    expect(result[hex(a)]?.lastStopEndedAt).toEqual(late)
    expect(result[hex(b)]?.lastStopEndedAt).toEqual(late)
    expect(result[hex(c)]?.lastStopEndedAt).toEqual(early)
    expect(result[hex(none)]).toEqual({ unplanned: null, planned: null, lastStopEndedAt: null })
  })

  it('does not report a planned stop that has not started or one that was cancelled as active', async () => {
    const reason = await seedReason()
    const wc = new Types.ObjectId()
    await PlannedStop.create(plannedStop(wc, reason._id, { status: 'planned' }))
    await PlannedStop.create(plannedStop(wc, reason._id, { status: 'cancelled' }))

    expect((await findMonitoringStops([hex(wc)]))[hex(wc)]?.planned).toBeNull()
  })

  it('answers an empty record for no ids and ignores duplicate ids', async () => {
    const wc = new Types.ObjectId()
    expect(await findMonitoringStops([])).toEqual({})
    expect(Object.keys(await findMonitoringStops([hex(wc), hex(wc)]))).toEqual([hex(wc)])
  })

  it('shows a renamed reason on the next read in the same process', async () => {
    const reason = await seedReason('Old name')
    const wc = new Types.ObjectId()
    await UnplannedStop.create(unplannedStop(wc, { reasonId: reason._id }))
    const name = async () => (await findMonitoringStops([hex(wc)]))[hex(wc)]?.unplanned?.reasonName

    expect(await name()).toBe('Old name')
    await reasonService.update(reason.id, { name: 'New name' }, hex(actor))

    expect(await name()).toBe('New name')
  })

  it('shows a reason created after the map was cached on the next read', async () => {
    const wc = new Types.ObjectId()
    await findMonitoringStops([hex(wc)])
    const reason = await reasonService.create(
      { code: `R-${++seq}`, name: 'Created later', usages: ['unplanned_stop'], affectsOee: true },
      hex(actor),
    )
    await UnplannedStop.create(unplannedStop(wc, { reasonId: reason._id }))

    expect((await findMonitoringStops([hex(wc)]))[hex(wc)]?.unplanned?.reasonName).toBe(
      'Created later',
    )
  })

  it('shows a deleted reason as no name on the next read', async () => {
    const reason = await seedReason('Doomed')
    const wc = new Types.ObjectId()
    await findMonitoringStops([hex(wc)])
    await reasonService.remove(reason.id, hex(actor))
    await UnplannedStop.create(unplannedStop(wc, { reasonId: reason._id }))

    expect((await findMonitoringStops([hex(wc)]))[hex(wc)]?.unplanned?.reasonName).toBeNull()
  })

  it('caches the reason-name map for 300 s', async () => {
    const wc = new Types.ObjectId()
    await findMonitoringStops([hex(wc)])
    const keys = await redisClient.keys('*')
    expect(keys).toHaveLength(1)
    const ttl = await redisClient.ttl(keys[0]?.replace(/^performance:/, '') as string)
    expect(ttl).toBeGreaterThan(290)
    expect(ttl).toBeLessThanOrEqual(300)
  })
})

describe('stop indexes', () => {
  it('unplanned stops have the partial index on ended stops', async () => {
    const index = (await UnplannedStop.collection.indexes()).find(
      i => i.name === 'workCenterId_1_endAt_-1_ended',
    )
    expect(index?.key).toEqual({ workCenterId: 1, endAt: -1 })
    expect(index?.partialFilterExpression).toEqual({ endAt: { $type: 'date' } })
  })

  it('planned stops have the partial index on ended stops', async () => {
    const index = (await PlannedStop.collection.indexes()).find(
      i => i.name === 'workCenterId_1_actualEndAt_-1_ended',
    )
    expect(index?.key).toEqual({ workCenterId: 1, actualEndAt: -1 })
    expect(index?.partialFilterExpression).toEqual({ actualEndAt: { $type: 'date' } })
  })
})

describe('findMonitoringStops query count', () => {
  const fourQueries = async (count: number) => {
    const ids = Array.from({ length: count }, () => new Types.ObjectId())
    const reason = await seedReason()
    await UnplannedStop.insertMany(ids.map(id => unplannedStop(id, { reasonId: reason._id })))
    await PlannedStop.insertMany(
      ids.map(id =>
        plannedStop(id, reason._id, {
          status: 'active',
          actualStartAt: new Date('2026-11-23T07:00:00.000Z'),
        }),
      ),
    )
    const wcIds = ids.map(hex)
    // The reason-name map is read once and cached; the four stop queries are what remains
    await findMonitoringStops(wcIds)

    const unplanned = await profileOperations('unplannedstops', () => findMonitoringStops(wcIds))
    const planned = await profileOperations('plannedstops', () => findMonitoringStops(wcIds))
    const kinds = (ops: mongoose.mongo.Document[]) =>
      ops.map(op => (op.command?.aggregate ? 'aggregate' : op.command?.find ? 'find' : op.op))
    return {
      result: unplanned.result,
      unplanned: kinds(unplanned.operations).sort(),
      planned: kinds(planned.operations).sort(),
    }
  }

  it.each([1, 50])('sends 4 queries for %i work centers', async count => {
    const { result, unplanned, planned } = await fourQueries(count)

    expect(Object.keys(result)).toHaveLength(count)
    expect(unplanned).toEqual(['aggregate', 'find'])
    expect(planned).toEqual(['aggregate', 'find'])
  })
})

// 20 work centers with 2,000 ended stops of each kind. The latest end of every one must come from
// the index alone: one aggregation per collection, a DISTINCT_SCAN, one key per work center.
describe('findMonitoringStops on many ended stops', () => {
  it('reads the latest end of 20 work centers with 2,000 ended stops of each kind in DISTINCT_SCANs', async () => {
    const reasonId = new Types.ObjectId()
    const workCenters = Array.from({ length: 20 }, () => new Types.ObjectId())
    const base = new Date('2026-01-01T00:00:00.000Z').getTime()
    const tomorrow = new Date(base + 400 * 86_400_000)
    const unplanned = []
    const planned = []
    for (const wc of workCenters) {
      for (let k = 0; k < 2000; k++) {
        const start = new Date(base + k * 3_600_000)
        unplanned.push(
          unplannedStop(wc, { startAt: start, endAt: new Date(start.getTime() + 600_000) }),
        )
        planned.push(
          plannedStop(wc, reasonId, {
            plannedStartAt: start,
            plannedEndAt: new Date(start.getTime() + 600_000),
            actualStartAt: start,
            actualEndAt: new Date(start.getTime() + 600_000),
          }),
        )
      }
      // Planned stops on record for tomorrow: they sort after the last ended one on a start index
      planned.push(
        plannedStop(wc, reasonId, {
          status: 'planned',
          plannedStartAt: tomorrow,
          plannedEndAt: new Date(tomorrow.getTime() + 600_000),
        }),
      )
    }
    await UnplannedStop.collection.insertMany(unplanned)
    await PlannedStop.collection.insertMany(planned)
    const ids = workCenters.map(hex)
    await findMonitoringStops(ids)

    const onUnplanned = await profileOperations('unplannedstops', () => findMonitoringStops(ids))
    const onPlanned = await profileOperations('plannedstops', () => findMonitoringStops(ids))

    const lastEnd = new Date(base + 1999 * 3_600_000 + 600_000)
    for (const id of ids) {
      expect(onUnplanned.result[id]).toEqual({
        unplanned: null,
        planned: null,
        lastStopEndedAt: lastEnd,
      })
    }

    const aggregateOf = (ops: mongoose.mongo.Document[]) => {
      const aggregates = ops.filter(op => op.command?.aggregate)
      expect(aggregates).toHaveLength(1)
      return aggregates[0] as mongoose.mongo.Document
    }
    const unplannedAggregate = aggregateOf(onUnplanned.operations)
    expect(unplannedAggregate.planSummary).toContain('DISTINCT_SCAN')
    expect(unplannedAggregate.planSummary).toContain('{ workCenterId: 1, endAt: -1 }')
    expect(unplannedAggregate.docsExamined).toBeLessThanOrEqual(20)
    const plannedAggregate = aggregateOf(onPlanned.operations)
    expect(plannedAggregate.planSummary).toContain('DISTINCT_SCAN')
    expect(plannedAggregate.planSummary).toContain('{ workCenterId: 1, actualEndAt: -1 }')
    expect(plannedAggregate.docsExamined).toBeLessThanOrEqual(20)

    const explainUnplanned = await UnplannedStop.aggregate(
      lastUnplannedEndPipeline(workCenters),
    ).explain('queryPlanner')
    expect(JSON.stringify(explainUnplanned)).toContain(
      '"indexName":"workCenterId_1_endAt_-1_ended"',
    )
    const explainPlanned = await PlannedStop.aggregate(lastPlannedEndPipeline(workCenters)).explain(
      'queryPlanner',
    )
    expect(JSON.stringify(explainPlanned)).toContain(
      '"indexName":"workCenterId_1_actualEndAt_-1_ended"',
    )
  })
})
