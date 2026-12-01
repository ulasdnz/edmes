import { randomUUID } from 'node:crypto'
import { Api, eventually } from './api.js'
import { publishSamples } from './plc.js'

export type Created = { _id: string }
export type PressLine = Awaited<ReturnType<typeof createPressLine>>

// A count based press: a stroke counter and a run-mode signal bound to its PLC, a shift (its own
// unless one is given), the work center and a product, all named after the work center code.
export async function createPressLine(api: Api, code: string, sharedShiftId?: string) {
  const deviceKey = code.toLowerCase()
  const tagType = await api.post<Created>('telemetry', '/api/v1/tag-types', {
    name: `${code} signals`,
  })
  const strokes = await api.post<Created>('telemetry', '/api/v1/tags', {
    name: `${code} strokes`,
    tagTypeId: tagType._id,
    behavior: 'counter',
    binding: { deviceKey, nodeId: 'strokes' },
  })
  const runMode = await api.post<Created>('telemetry', '/api/v1/tags', {
    name: `${code} run mode`,
    tagTypeId: tagType._id,
    behavior: 'binary',
    binding: { deviceKey, nodeId: 'run' },
  })
  const shift = sharedShiftId
    ? { _id: sharedShiftId }
    : await api.post<Created>('work-center', '/api/v1/shifts', {
        name: `${code} day`,
        startHour: 0,
        startMinute: 0,
        endHour: 23,
        endMinute: 59,
      })
  const press = await api.post<Created>('work-center', '/api/v1/work-centers', {
    code,
    name: code,
    type: 'physical',
    productivityMode: 'count_based',
    tagBindings: { runModeTagId: runMode._id, productionCounterTagId: strokes._id },
    shiftIds: [shift._id],
  })
  const uom = await api.post<Created>('production', '/api/v1/uoms', {
    code: `${code}-PCS`,
    name: `${code} piece`,
    symbol: 'pcs',
  })
  const product = await api.post<Created>('production', '/api/v1/products', {
    code: `${code}-PART`,
    name: `${code} part`,
    kind: 'finished',
    uomId: uom._id,
  })
  return { deviceKey, strokes, shift, press, product }
}

export function createStandard(
  api: Api,
  line: PressLine,
  validFrom: Date,
  idealOutputPerMinute: number,
  counterMultiplier: number,
  backdateReason?: string,
) {
  return api.post('production', '/api/v1/product-standards', {
    productId: line.product._id,
    workCenterId: line.press._id,
    validFrom: validFrom.toISOString(),
    idealOutputPerMinute,
    counterMultiplier,
    backdateReason,
  })
}

export async function startJobOrder(
  api: Api,
  line: PressLine,
  code: string,
  start: Date,
  dueAt?: Date,
) {
  const jobOrder = await api.post<Created>('production', '/api/v1/job-orders', {
    code,
    productId: line.product._id,
    workCenterId: line.press._id,
    targetQuantity: 1000,
    dueAt: dueAt?.toISOString(),
  })
  await api.post('production', `/api/v1/job-orders/${jobOrder._id}/start`, {
    startTime: start.toISOString(),
  })
  return jobOrder
}

// The PLC stroke counter goes up by one every 6 seconds, 10 strokes a minute.
export function publishStrokes(line: PressLine, from: Date, to: Date) {
  const strokes = (to.getTime() - from.getTime()) / 6000
  return publishSamples(
    line.deviceKey,
    'strokes',
    Array.from({ length: strokes + 1 }, (_, k) => ({
      value: 1000 + k,
      time: new Date(from.getTime() + k * 6000),
    })),
  )
}

export function scrap(
  api: Api,
  line: PressLine,
  jobOrder: Created,
  amount: number,
  from: Date,
  to: Date,
) {
  return api.post('production', '/api/v1/scrap-entries', {
    jobOrderId: jobOrder._id,
    shiftId: line.shift._id,
    amount,
    startTime: from.toISOString(),
    endTime: to.toISOString(),
  })
}

// Telemetry ingests MQTT messages asynchronously.
export function strokesIngested(line: PressLine, from: Date, to: Date, total: number) {
  return eventually(
    () =>
      Api.internal().post<{ total: number }>(
        'telemetry',
        `/internal/v1/historian/${line.strokes._id}/produced-summary`,
        { windows: [{ from: from.toISOString(), to: to.toISOString() }] },
      ),
    summary => summary.total === total,
  )
}

export function oeeOf(api: Api, workCenterId: string, from: Date, to: Date) {
  const query = new URLSearchParams({
    workCenterId,
    from: from.toISOString(),
    to: to.toISOString(),
  })
  return api.get('performance', `/api/v1/oee?${query}`)
}

const PLANT_TIMEZONE = 'Europe/Istanbul'
const MINUTE = 60_000

export type FloorShift = { name: string; startOffsetMin: number; durationMin: number }

export type SeededFloor = {
  // The physical work centers, in creation order
  workCenters: Array<{ id: string; code: string; line: PressLine }>
  // Composes the first three physical work centers
  virtualWorkCenterId: string
  // The moment the floor was seeded at, to the minute, and the first shift's window up to it
  now: Date
  from: Date
  to: Date
}

// The hour and minute on the plant's clock
export function plantClock(instant: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: PLANT_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant)
  const part = (type: string) => Number(parts.find(p => p.type === type)?.value)
  return { hour: part('hour'), minute: part('minute') }
}

// Runs the tasks a few at a time, in order
export async function inChunks<T, R>(
  items: T[],
  size: number,
  task: (item: T, index: number) => Promise<R>,
) {
  const results: R[] = []
  for (let i = 0; i < items.length; i += size) {
    const chunk = items.slice(i, i + size)
    results.push(...(await Promise.all(chunk.map((item, k) => task(item, i + k)))))
  }
  return results
}

// A floor of count based presses, each with a standard, a running job order, 60 strokes and a closed
// unplanned and planned stop, plus one virtual work center over the first three. The shifts are set
// from the moment of the call on the plant's clock, so the suite passes at any hour: by default one
// 8 hour shift that started 4 hours ago, which every work center shares. `shifts` gives
// the start in minutes from now (negative: before) and the length of each; the work centers take
// them in turn.
export async function seedFloor(
  api: Api,
  {
    workCenters,
    shifts = [{ name: 'Day', startOffsetMin: -240, durationMin: 480 }],
  }: { workCenters: number; shifts?: FloorShift[] },
): Promise<SeededFloor> {
  const now = new Date(Math.floor(Date.now() / MINUTE) * MINUTE)
  const at = (offsetMin: number) => new Date(now.getTime() + offsetMin * MINUTE)
  // Unique per call: two floors of one size seeded within the same minute would otherwise ask for the
  // same shift and reason names, which the services refuse
  const run =
    `${now.getTime().toString(36)}-${workCenters}-${randomUUID().slice(0, 4)}`.toUpperCase()

  const me = await api.get<{ _id: string }>('user', '/api/v1/users/me')
  const createdShifts = await Promise.all(
    shifts.map(async ({ name, startOffsetMin, durationMin }) => {
      const start = plantClock(at(startOffsetMin))
      const end = plantClock(at(startOffsetMin + durationMin))
      return api.post<Created>('work-center', '/api/v1/shifts', {
        name: `${name} ${run}`,
        startHour: start.hour,
        startMinute: start.minute,
        endHour: end.hour,
        endMinute: end.minute,
      })
    }),
  )
  const unplannedReason = await api.post<Created>('performance', '/api/v1/reasons', {
    code: `UNPLANNED-${run}`,
    name: `Jam ${run}`,
    usages: ['unplanned_stop'],
  })
  const plannedReason = await api.post<Created>('performance', '/api/v1/reasons', {
    code: `PLANNED-${run}`,
    name: `Cleaning ${run}`,
    usages: ['planned_stop'],
  })

  // Each standard goes to production right after its work center is created, with the token that
  // created it, while the other work centers of the chunk are still being created and granted
  const created: SeededFloor['workCenters'] = await inChunks(
    Array.from({ length: workCenters }, (_, i) => i),
    8,
    async i => {
      const code = `FL-${run}-${String(i + 1).padStart(3, '0')}`
      const line = await createPressLine(api, code, createdShifts[i % createdShifts.length]._id)
      await createStandard(api, line, at(-180), 40, 4)
      await startJobOrder(api, line, `JO-${code}`, at(-120), at(360))
      return { id: line.press._id, code, line }
    },
  )

  await inChunks(created, 8, async ({ id, line }) => {
    // 60 strokes, one a minute, up to two minutes ago
    await publishSamples(
      line.deviceKey,
      'strokes',
      Array.from({ length: 61 }, (_, k) => ({ value: 1000 + k, time: at(-62 + k) })),
    )
    const unplanned = await api.post<Created>('performance', '/api/v1/unplanned-stops', {
      workCenterId: id,
      startAt: at(-100).toISOString(),
      reasonId: unplannedReason._id,
    })
    await api.post('performance', `/api/v1/unplanned-stops/${unplanned._id}/close`, {
      endAt: at(-90).toISOString(),
    })
    await api.post('performance', '/api/v1/planned-stops', {
      workCenterId: id,
      reasonId: plannedReason._id,
      plannedOwnerId: me._id,
      plannedStartAt: at(-80).toISOString(),
      plannedEndAt: at(-70).toISOString(),
      actualStartAt: at(-80).toISOString(),
      actualEndAt: at(-70).toISOString(),
      status: 'closed',
    })
  })

  // The strokes arrive over MQTT and are ingested asynchronously; the first one is the baseline
  await inChunks(created, 8, ({ line }) => strokesIngested(line, at(-62), at(0), 60))

  const composed = created.slice(0, 3).map(wc => ({ workCenterId: wc.id }))
  const average = { rule: 'average', contributors: composed }
  const virtual = await api.post<Created>('work-center', '/api/v1/work-centers', {
    code: `FL-${run}-VIRTUAL`,
    name: `Virtual ${run}`,
    type: 'virtual',
    metricComposition: { availability: average, productivity: average, quality: average },
  })

  return {
    workCenters: created,
    virtualWorkCenterId: virtual._id,
    now,
    from: at(shifts[0].startOffsetMin),
    to: now,
  }
}
