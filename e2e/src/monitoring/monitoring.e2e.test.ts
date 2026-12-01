import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { Api, loginAsAdmin } from '../support/api.js'
import {
  type Chart,
  chartOf,
  cold,
  dropPasses,
  dropRedisPasses,
  EVERY_PERMISSION,
  EVERY_SECTION,
  expectOnlyChunksAdded,
  freshWindow,
  lineOf,
  measure,
  type Plant,
  plantOf,
  type Read,
  type Row,
  traced,
  workCentersOf,
} from '../support/monitoring.js'
import { readPerformanceLog } from '../support/perf-log.js'
import { publishSamples } from '../support/plc.js'
import {
  type Created,
  createPressLine,
  createStandard,
  type SeededFloor,
  seedFloor,
  startJobOrder,
  strokesIngested,
} from '../support/seed-floor.js'
import { startService, stopService } from '../support/services.js'
import { createRestrictedUser } from '../support/users.js'

// The monitoring API's acceptance (spec section 8) on the real services: that a request's calls do
// not grow with the work centers, that passes are shared and computed only on demand, that one
// stopped dependency fails only its sections, and who sees what. What the requests cost (durations,
// the Overview, Redis memory) is measured by monitoring.measure.test.ts (`pnpm test:measure`).

const results: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'monitoring.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
})

describe('Monitoring API on the real services', () => {
  it(
    'calls the other services as often for 1, 10 and 50 work centers',
    async () => {
      const { api: admin } = await loginAsAdmin()
      // The ten-section reads by work center count, and the plant reads by floor, cold
      const everySectionReads = new Map<number, Read>()
      const plantReads = new Map<number, { plant: Read; production: Read }>()
      for (const size of [10, 50]) {
        const floor = await seedFloor(admin, { workCenters: size })
        const ids = floor.workCenters.map(wc => wc.id)
        const user = await createRestrictedUser(admin, EVERY_PERMISSION, ids)
        if (size === 10) {
          const single = await createRestrictedUser(admin, EVERY_PERMISSION, [ids[0]])
          const one = await cold(workCentersOf(single, `include=${EVERY_SECTION}`))
          expect(one.value).toHaveLength(1)
          expect(one.value[0].errors).toEqual([])
          everySectionReads.set(1, one.line)
        }
        const every = await cold(workCentersOf(user, `include=${EVERY_SECTION}`))
        expect(every.value).toHaveLength(size)
        for (const row of every.value) expect(row.errors).toEqual([])
        // The current and the previous shift's pass of each work center
        expect(every.line.passes).toBe(2 * size)
        everySectionReads.set(size, every.line)
        // Closed periods kept (closed-period figures spec): once only Redis forgot its passes, a
        // read computes each work center's current shift and finds its previous shift kept
        await dropRedisPasses()
        const refreshed = await measure(workCentersOf(user, `include=${EVERY_SECTION}`))
        expect(refreshed.value).toHaveLength(size)
        for (const row of refreshed.value) expect(row.errors).toEqual([])
        expect(refreshed.line.passes).toBe(size)
        const plant = await cold(plantOf(user))
        expect(plant.value.errors).toEqual([])
        const production = await cold(chartOf(user))
        plantReads.set(size, { plant: plant.line, production: production.line })
      }

      // A call per work center would add calls at each step. The plant figures cover the whole
      // plant, whose size the reads log.
      expectOnlyChunksAdded(everySectionReads.get(1) as Read, everySectionReads.get(10) as Read)
      expectOnlyChunksAdded(everySectionReads.get(10) as Read, everySectionReads.get(50) as Read)
      const [ten, fifty] = [plantReads.get(10), plantReads.get(50)] as Array<{
        plant: Read
        production: Read
      }>
      expectOnlyChunksAdded(ten.plant, fifty.plant)
      expectOnlyChunksAdded(ten.production, fifty.production)
      results.downstreamCalls = {
        everySection: Object.fromEntries(
          [...everySectionReads].map(([n, line]) => [n, line.downstreamCalls]),
        ),
        plant: Object.fromEntries(
          [...plantReads].map(([n, reads]) => [
            n,
            { workCenters: reads.plant.workCenters, calls: reads.plant.downstreamCalls },
          ]),
        ),
        production: Object.fromEntries(
          [...plantReads].map(([n, reads]) => [
            n,
            { workCenters: reads.production.workCenters, calls: reads.production.downstreamCalls },
          ]),
        ),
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
