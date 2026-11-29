import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, describe, expect, inject, it } from 'vitest'
import { loginAsAdmin } from '../support/api.js'
import {
  chartOf,
  cold,
  dropPasses,
  EVERY_PERMISSION,
  EVERY_SECTION,
  expectOnlyChunksAdded,
  firstColdWarm,
  freshWindow,
  LIVE_FLOOR,
  loadOverview,
  measureOee,
  passesOf,
  passMemory,
  plantOf,
  type Read,
  summary,
  workCentersOf,
} from '../support/monitoring.js'
import { seedFloor } from '../support/seed-floor.js'
import { createRestrictedUser } from '../support/users.js'

// The monitoring API's measurements (spec section 8) on the real services, on the floors the
// baseline measured: what each request costs, cold and warm, and what it calls, the Overview at 400
// work centers and the memory its passes take in Redis. The numbers go to monitoring-measure.json in
// the run's log folder, and to docs/performance/monitoring-baseline.md.

const FLOOR_SIZES = [10, 50, 400]

const results: Record<string, unknown> = {}

afterAll(async () => {
  await writeFile(
    resolve(inject('logDir'), 'monitoring-measure.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
})

describe('Monitoring API measured on the real services', () => {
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
})
