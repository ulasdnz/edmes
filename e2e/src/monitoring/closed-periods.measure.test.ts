import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { MongoClient } from 'mongodb'
import { afterAll, describe, expect, inject, it } from 'vitest'
import { type Api, loginAsAdmin } from '../support/api.js'
import {
  chartOf,
  dropPasses,
  EVERY_PERMISSION,
  eventsHandled,
  LIVE_FLOOR,
  lineOf,
  loadOverview,
  measure,
  type Send,
  summary,
  traced,
  workCentersOf,
} from '../support/monitoring.js'
import { seedHistory } from '../support/seed-history.js'
import { createRestrictedUser } from '../support/users.js'

// Closed periods kept (closed-period figures spec, section 7), at a plant of 460 over 30 days under
// the compose limits: the 30- and 7-day charts filling an empty store, then with it full and only
// their live pieces computed; one plant day computed again; the Overview with the previous shift
// kept and at a shift change, when it is not yet; the screens together, store full and store empty;
// and what the store holds. Results go to closed-periods-measure.json in the run's log folder.

const PLANT = Number(process.env.MEASURE_PLANT ?? 460)
const FLOOR = Math.min(400, PLANT)
const results: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'closed-periods-measure.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
})

// The kept passes, in performance's database
async function withKept<T>(fn: (kept: import('mongodb').Collection) => Promise<T>): Promise<T> {
  const client = await MongoClient.connect(inject('mongoUrl'))
  try {
    return await fn(client.db('e2e-performance').collection('kept_passes'))
  } finally {
    await client.close()
  }
}

// Waits for the start of the next 30 s window, so every live pass is computed again
async function nextWindow() {
  await sleep(30_000 - (Date.now() % 30_000) + 250)
}

type Chart = { series: Array<{ buckets: Array<{ from: string }> }>; errors: unknown[] }

async function timed<T>(send: Send<T>) {
  const read = await measure(send)
  return { value: read.value, figures: summary(read) }
}

describe('Closed periods kept, under compose limits, over 30 days of history', () => {
  it(
    `measures the charts, the Overview and the store at a plant of ${PLANT}`,
    async () => {
      const { api: admin } = await loginAsAdmin()
      const history = await seedHistory(admin, PLANT)
      results.seed = { now: history.now.toISOString(), counts: history.counts }
      const ids = history.workCenters.map(wc => wc.id)
      const user: Api = await createRestrictedUser(admin, EVERY_PERMISSION, ids.slice(0, FLOOR))
      const chart = (range: string) => chartOf(user, range) as unknown as Send<Chart>
      const emptyStore = async () => {
        await dropPasses()
        await withKept(kept => kept.deleteMany({}))
      }

      await eventsHandled()
      results.overviewFirst = await loadOverview(user)

      const ranges: Record<string, unknown> = {}
      for (const range of ['last30Days', 'last7Days']) {
        await eventsHandled()
        await emptyStore()
        await nextWindow()
        const fill = await timed(chart(range))
        expect(fill.value.errors).toEqual([])
        await nextWindow()
        const storeFull = await timed(chart(range))
        const warm = await timed(chart(range))
        ranges[range] = { fill: fill.figures, storeFull: storeFull.figures, warm: warm.figures }
      }
      // The 30-day days were dropped before the 7-day run: fill them again, a second sample
      await nextWindow()
      const refill = await timed(chart('last30Days'))
      ranges.last30DaysRefill = refill.figures

      // One closed plant day of every work center computed again: yesterday's kept days dropped
      const buckets = refill.value.series[0]?.buckets ?? []
      const yesterday = buckets[buckets.length - 2]?.from as string
      await nextWindow()
      const dropped = await withKept(kept =>
        kept.deleteMany({ variant: 'production', key: { $regex: `:day:${yesterday}:` } }),
      )
      ranges.oneDayRecomputed = {
        day: yesterday,
        dropped: dropped.deletedCount,
        ...(await timed(chart('last30Days'))).figures,
      }
      await nextWindow()
      ranges.today = (await timed(chart('today'))).figures
      results.ranges = ranges

      // The previous shift's kept passes, as at a shift change before anyone read them
      const dropPrevious = () =>
        withKept(kept => kept.deleteMany({ variant: 'full', key: { $regex: ':full:none:' } }))
      await nextWindow()
      const kept = await loadOverview(user)
      await nextWindow()
      await dropPrevious()
      const atShiftChange = await loadOverview(user)
      results.overview = { previousShiftKept: kept, atShiftChange }

      results.store = await withKept(async collection => {
        const stats = await collection.db.command({ collStats: 'kept_passes' })
        const byKind = await collection
          .aggregate([
            {
              $group: {
                _id: {
                  variant: '$variant',
                  step: { $arrayElemAt: [{ $split: ['$key', ':'] }, 4] },
                },
                passes: { $sum: 1 },
                partsBytes: { $sum: { $strLenBytes: '$parts' } },
              },
            },
          ])
          .toArray()
        return {
          count: stats.count,
          size: stats.size,
          avgObjSize: stats.avgObjSize,
          storageSize: stats.storageSize,
          totalIndexSize: stats.totalIndexSize,
          byKind,
        }
      })

      // The screens open together: both long charts, today, the Live floor and the Overview
      const together = async (prepare: () => Promise<unknown>) => {
        await eventsHandled()
        await nextWindow()
        await prepare()
        const started = performance.now()
        const [c30, c7, today, floor, overview] = await Promise.all([
          traced(chart('last30Days')),
          traced(chart('last7Days')),
          traced(chart('today')),
          traced(workCentersOf(user, `include=${LIVE_FLOOR}`)),
          loadOverview(user),
        ])
        const line = async (r: { clientMs: number; traceId: string }) =>
          summary({ clientMs: r.clientMs, line: await lineOf('monitoring.read', r.traceId) })
        return {
          totalMs: Math.round(performance.now() - started),
          last30Days: await line(c30),
          last7Days: await line(c7),
          today: await line(today),
          liveFloor: await line(floor),
          overview,
        }
      }
      results.together = {
        storeFull: await together(async () => {}),
        atShiftChange: await together(dropPrevious),
        storeEmpty: await together(emptyStore),
      }
    },
    180 * 60_000,
  )
})
