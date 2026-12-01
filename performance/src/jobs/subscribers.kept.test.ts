import { Types } from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The subscribers' module builds its Redis clients when it loads, so Redis starts first
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { closeRedis, initRedis } from '../lib/redis.js'
import { KeptPass } from '../modules/oee/kept-pass.model.js'
import {
  beginKeptLoad,
  dropAllKept,
  endKeptLoad,
  type KeptWrite,
  writeKept,
} from '../modules/oee/kept-passes.js'
import type { PassRequest, PassResult } from '../modules/oee/oee.compute.js'
import { __test__ } from './subscribers.js'

const { streams, onGap } = __test__
const A = new Types.ObjectId().toString()
const B = new Types.ObjectId().toString()
// In the future of the real clock: MongoDB's TTL monitor deletes a pass whose expiresAt has passed,
// at any moment of a test
const KEEP_UNTIL = new Date(Date.now() + 24 * 60 * 60_000)
const day = (d: number, hhmm = '00:00') => new Date(`2026-01-0${d}T${hhmm}:00.000Z`)
const iso = (d: Date) => d.toISOString()

// Kept passes of work centers A and B, days 1 to 3, both variants; A's read tag t-A
async function seed(): Promise<void> {
  const passes: KeptWrite[] = []
  for (const wc of [A, B]) {
    for (const d of [1, 2, 3]) {
      for (const variant of ['production', 'full'] as const) {
        const request: PassRequest = {
          workCenterId: wc,
          from: day(d),
          to: day(d + 1),
          end: day(d + 1),
          step: 'day',
          variant,
          keepUntil: KEEP_UNTIL,
        }
        passes.push({
          key: `${wc}:${variant}:${d}`,
          request,
          result: {
            summary: {},
            timeline: null,
            buckets: null,
            detail: null,
          } as unknown as PassResult,
          tagId: wc === A ? 't-A' : 't-B',
        })
      }
    }
  }
  const since = beginKeptLoad()
  await writeKept(passes, since)
  endKeptLoad(since)
}

// The kept keys left, as `<A|B>:<variant>:<day>`
async function left(): Promise<string[]> {
  const docs = await KeptPass.find({}, { key: 1 }).lean()
  return docs.map(d => d.key.replace(A, 'A').replace(B, 'B')).sort()
}
const all = ['A', 'B'].flatMap(wc =>
  [1, 2, 3].flatMap(d => [`${wc}:full:${d}`, `${wc}:production:${d}`]),
)
const without = (...gone: string[]) => all.filter(k => !gone.includes(k)).sort()

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  await dropAllKept('test')
  await seed()
})

describe('what each change drops (closed-period figures spec 6.2)', () => {
  it('a scrap entry drops both variants of its work center over its span', async () => {
    await streams['events.production']['scrap_entry.updated']({
      workCenterId: A,
      affected: { from: iso(day(2, '07:00')), to: iso(day(2, '08:00')) },
    })
    expect(await left()).toEqual(without('A:full:2', 'A:production:2'))
  })

  it('a backdated job start drops from its start on', async () => {
    await streams['events.production']['job_order.started']({
      workCenterId: A,
      affected: { from: iso(day(2, '22:00')), to: null },
    })
    expect(await left()).toEqual(
      without('A:full:2', 'A:production:2', 'A:full:3', 'A:production:3'),
    )
  })

  it('an unplanned stop drops only OEE passes, a planned stop both', async () => {
    await streams['events.performance']['unplanned_stop.closed']({
      workCenterId: A,
      affected: { from: iso(day(3, '10:00')), to: null },
    })
    expect(await left()).toEqual(without('A:full:3'))
    await streams['events.performance']['planned_stop.created']({
      workCenterId: B,
      affected: { from: iso(day(3, '10:00')), to: null },
    })
    expect(await left()).toEqual(without('A:full:3', 'B:full:3', 'B:production:3'))
  })

  it('a reason drops every OEE pass and no production one', async () => {
    await streams['events.performance']['reason.updated']({ reasonId: 'r' })
    expect(await left()).toEqual(all.filter(k => k.includes(':production:')).sort())
  })

  it("a policy drops its work center's OEE passes, the plant default every work center's", async () => {
    await streams['events.performance']['policy.updated']({ workCenterId: A })
    expect(await left()).toEqual(without('A:full:1', 'A:full:2', 'A:full:3'))
    await streams['events.performance']['policy.updated']({ workCenterId: null })
    expect(await left()).toEqual(all.filter(k => k.includes(':production:')).sort())
  })

  it('a product drops production passes everywhere only when its unit changed', async () => {
    await streams['events.production']['product.updated']({ productId: 'p', uomChanged: false })
    expect(await left()).toEqual(all.sort())
    await streams['events.production']['product.updated']({ productId: 'p', uomChanged: true })
    expect(await left()).toEqual(all.filter(k => k.includes(':full:')).sort())
  })

  it('an event without its span drops its work center for all time', async () => {
    await streams['events.production']['quantity_adjustment.created']({ workCenterId: B })
    expect(await left()).toEqual(all.filter(k => k.startsWith('A:')).sort())
  })

  it('a late sample drops from its time on, a sample after the last kept end nothing', async () => {
    const sample = (occurredAt: Date) =>
      streams['events.telemetry']['tag.value.recorded']({
        tagId: 't-A',
        behavior: 'counter',
        value: 1,
        occurredAt: iso(occurredAt),
        previousOccurredAt: null,
      })
    await sample(new Date(day(4).getTime() + 1_000))
    expect(await left()).toEqual(all.sort())
    await sample(day(3, '06:00'))
    expect(await left()).toEqual(without('A:full:3', 'A:production:3'))
  })

  it('a gap drops everything, except on the user stream', async () => {
    await onGap({ stream: 'events.user', publisher: 'p', reason: 'missed', missed: 1 })
    expect(await left()).toEqual(all.sort())
    await onGap({ stream: 'events.telemetry', publisher: 'p', reason: 'publisher_restarted' })
    expect(await left()).toEqual([])
  })
})
