import { type Db, type Document, MongoClient, ObjectId } from 'mongodb'
import { inject } from 'vitest'
import { Api } from './api.js'
import { inChunks, plantClock } from './seed-floor.js'

type Created = { _id: string }

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

// ── The history's shape ─────────────────────────────────────────────────────
// docs/performance/monitoring-baseline.md, "After, under compose limits", says why each value.

// last30Days is the longest range (spec section 3.2); one day more gives its first day a previous
// shift
const DAYS = 30
// Three 8-hour shifts cover the day. The measurement runs 4 hours into the current one, as the
// earlier measurement did
export const SHIFT = 480 * MINUTE
const INTO_SHIFT = 240 * MINUTE
// Two job orders a shift, each after a 10-minute changeover, in minutes from the shift's start
const JOBS: Array<[number, number]> = [
  [10, 220],
  [230, 470],
]
// One planned break a shift
const BREAK: [number, number] = [120, 150]
// The load model of docs/operations/mqtt-broker-capacity.md: every machine stops for 3 minutes in
// every 30, here from 15 minutes into each job order
const FIRST_STOP = 15
const STOP_EVERY = 30
const STOP_LENGTH = 3
// A counter or speed reading a minute while a job order runs, stored when it differs from the last
// one as ingestion does. The summaries read 2 documents a window, plus 1 a counter reset, by index
// seeks, however dense the samples are
const SAMPLE_EVERY = MINUTE
// The counter is zeroed this long into each job order, so every job order is a reset
const RESET_AFTER = 30_000
// One work center in five is speed based, measured in metres
const SPEED_EVERY = 5
// The standards: 30 parts a minute at one count a part; 50 metres a minute
const IDEAL_COUNT = 30
const IDEAL_SPEED = 50
// One operator tends four machines
const MACHINES_PER_OPERATOR = 4

export type HistoryWorkCenter = {
  id: string
  code: string
  speed: boolean
  tagId: string
  productIds: [string, string]
  // Counts a minute while running, against IDEAL_COUNT
  rate: number
}

export type SeededHistory = {
  workCenters: HistoryWorkCenter[]
  // Composes the first three work centers
  virtualWorkCenterId: string
  now: Date
  // The current shift's start, 4 hours before `now`
  shiftStart: Date
  counts: Record<string, number>
  durationsMs: Record<string, number>
}

type Interval = [number, number]
type Pred = {
  value: number
  at: number
  prevValue: number | null
  prevTs: Date | null
  cumArea: number
  seq: number
}

// A counter sample as telemetry's ingestion stores it (sample-builder.ts): the two before it, and
// whether it ends a reset
function counterSample(value: number, at: number, pred: Pred | undefined) {
  const prevValue = pred?.value ?? null
  const prev2Value = pred?.prevValue ?? null
  const reset =
    prev2Value !== null &&
    prevValue !== null &&
    ((prev2Value > value && value > prevValue) || (prev2Value > prevValue && prevValue > value))
  return {
    occurredAt: new Date(at),
    value,
    prevValue,
    prevTs: pred ? new Date(pred.at) : null,
    prev2Value,
    prev2Ts: pred?.prevTs ?? null,
    reset,
  }
}

// A speed sample as telemetry's ingestion stores it: the running integral and its place in the chain
function speedSample(value: number, at: number, pred: Pred | undefined) {
  return {
    occurredAt: new Date(at),
    value,
    prevValue: pred?.value ?? null,
    prevTs: pred ? new Date(pred.at) : null,
    cumArea: pred ? pred.cumArea + pred.value * (at - pred.at) : 0,
    seq: pred ? pred.seq + 1 : 1,
  }
}

const nextPred = (
  sample: { value: number; occurredAt: Date },
  pred: Pred | undefined,
  speed: { cumArea: number; seq: number } | null,
): Pred => ({
  value: sample.value,
  at: sample.occurredAt.getTime(),
  prevValue: pred?.value ?? null,
  prevTs: pred ? new Date(pred.at) : null,
  cumArea: speed?.cumArea ?? 0,
  seq: speed?.seq ?? 0,
})

const overlap = (a: Interval, b: Interval) =>
  Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]))

type Context = {
  now: number
  shiftStart: number
  shiftIds: ObjectId[]
  adminId: ObjectId
  reasons: Record<'jam' | 'waiting' | 'pause' | 'defect' | 'test', ObjectId>
}

// Everything one work center has on record over the history, with the counter's value at the end of
// its last ended job order, which the seed checks against telemetry
function historyOf(wc: HistoryWorkCenter, index: number, ctx: Context) {
  const { now, shiftStart, adminId, reasons } = ctx
  const workCenterId = new ObjectId(wc.id)
  const jobs: Array<{ start: number; end: number | null; shiftId: ObjectId; productId: ObjectId }> =
    []
  const stopped: Interval[] = []
  const planned: Document[] = []
  const unplanned: Document[] = []
  const at = (ms: number) => new Date(ms)

  for (let day = DAYS; day >= 0; day--) {
    for (let s = 0; s < 3; s++) {
      const start = shiftStart - day * DAY + s * SHIFT
      if (start > now) continue
      const shiftId = ctx.shiftIds[s] as ObjectId
      const pause: Interval = [start + BREAK[0] * MINUTE, start + BREAK[1] * MINUTE]
      if (pause[1] <= now) {
        stopped.push(pause)
        planned.push({
          workCenterId,
          reasonId: reasons.pause,
          plannedOwnerId: adminId,
          source: 'manual',
          startMode: 'manual',
          status: 'closed',
          plannedStartAt: at(pause[0]),
          plannedEndAt: at(pause[1]),
          actualStartAt: at(pause[0]),
          actualEndAt: at(pause[1]),
          scheduleId: null,
          templateId: null,
          operatorId: null,
          closedBy: adminId,
          description: null,
          createdBy: adminId,
          updatedBy: adminId,
          createdAt: at(pause[0] - DAY),
          updatedAt: at(pause[1]),
          __v: 0,
        })
      }
      JOBS.forEach(([from, to], j) => {
        const jobStart = start + from * MINUTE
        const jobEnd = start + to * MINUTE
        if (jobStart >= now) return
        jobs.push({
          start: jobStart,
          end: jobEnd <= now ? jobEnd : null,
          shiftId,
          productId: new ObjectId(wc.productIds[j]),
        })
        let k = 0
        for (
          let t = jobStart + FIRST_STOP * MINUTE;
          t + STOP_LENGTH * MINUTE <= Math.min(jobEnd, now);
          t += STOP_EVERY * MINUTE
        ) {
          const stop: Interval = [t, t + STOP_LENGTH * MINUTE]
          if (overlap(stop, pause) > 0) continue
          stopped.push(stop)
          // A third without a reason yet, a third with one that affects OEE, a third with one that
          // does not
          const reasonId = [null, reasons.jam, reasons.waiting][k++ % 3]
          unplanned.push({
            workCenterId,
            reasonId,
            source: 'run_mode',
            startAt: at(stop[0]),
            endAt: at(stop[1]),
            debounceMs: null,
            convertedToPlannedStopId: null,
            operatorId: null,
            closedBy: null,
            approvedAt: null,
            approvedBy: null,
            description: null,
            createdBy: null,
            updatedBy: null,
            createdAt: at(stop[0]),
            updatedAt: at(stop[1]),
            __v: 0,
          })
        }
      })
    }
  }

  // The floor as it stands now: one work center in ten in an open stop that has no reason yet, and
  // one in ten in an active planned stop
  if (index % 10 === 3) {
    stopped.push([now - 2 * MINUTE, now + MINUTE])
    unplanned.push({
      workCenterId,
      reasonId: null,
      source: 'manual',
      startAt: at(now - 2 * MINUTE),
      endAt: null,
      debounceMs: null,
      convertedToPlannedStopId: null,
      operatorId: null,
      closedBy: null,
      approvedAt: null,
      approvedBy: null,
      description: null,
      createdBy: adminId,
      updatedBy: null,
      createdAt: at(now - 2 * MINUTE),
      updatedAt: at(now - 2 * MINUTE),
      __v: 0,
    })
  }
  if (index % 10 === 7) {
    stopped.push([now - 5 * MINUTE, now + MINUTE])
    planned.push({
      workCenterId,
      reasonId: reasons.pause,
      plannedOwnerId: adminId,
      source: 'manual',
      startMode: 'manual',
      status: 'active',
      plannedStartAt: at(now - 5 * MINUTE),
      plannedEndAt: at(now + 10 * MINUTE),
      actualStartAt: at(now - 5 * MINUTE),
      actualEndAt: null,
      scheduleId: null,
      templateId: null,
      operatorId: null,
      closedBy: null,
      description: null,
      createdBy: adminId,
      updatedBy: adminId,
      createdAt: at(now - 5 * MINUTE),
      updatedAt: at(now - 5 * MINUTE),
      __v: 0,
    })
  }

  const samples: Document[] = []
  const jobOrders: Document[] = []
  const scrap: Document[] = []
  const adjustments: Document[] = []
  let pred: Pred | undefined
  // Set inside the loop below, which TypeScript does not follow
  let lastEnded = null as { from: Date; to: Date; produced: number } | null
  const speedValue = (IDEAL_SPEED * wc.rate) / IDEAL_COUNT
  jobs.forEach((job, n) => {
    const end = job.end ?? now
    // The stops inside this job order, a handful, so each sample looks at only those
    const inside = stopped.filter(([a, b]) => b > job.start && a < end)
    const runningMs = (from: number, to: number) =>
      to - from - inside.reduce((sum, s) => sum + overlap([from, to], s), 0)
    const isStopped = (t: number) => inside.some(([a, b]) => t >= a && t < b)
    let produced = 0
    // Ingestion stores a value only when it differs from the tag's last one (same_value)
    if (wc.speed) {
      for (let t = job.start; t <= end; t += SAMPLE_EVERY) {
        // The line stops at the job order's end; running, its speed wavers within 3 %
        const wave = 1 + ((Math.floor(t / MINUTE) % 7) - 3) / 100
        const value = isStopped(t) || t === job.end ? 0 : speedValue * wave
        if (pred && value === pred.value) continue
        const sample = speedSample(value, t, pred)
        samples.push(sample)
        pred = nextPred(sample, pred, sample)
      }
      produced = (speedValue * runningMs(job.start, end)) / MINUTE
    } else {
      let value = 0
      let last = job.start + RESET_AFTER
      const zeroed = counterSample(0, last, pred)
      samples.push(zeroed)
      pred = nextPred(zeroed, pred, null)
      for (let t = job.start + SAMPLE_EVERY; t <= end; t += SAMPLE_EVERY) {
        value += Math.round((wc.rate * runningMs(last, t)) / MINUTE)
        last = t
        if (value === pred.value) continue
        const sample = counterSample(value, t, pred)
        samples.push(sample)
        pred = nextPred(sample, pred, null)
      }
      produced = value
    }
    if (job.end !== null) {
      lastEnded = { from: new Date(job.start), to: new Date(job.end), produced }
    }

    const jobOrderId = new ObjectId()
    jobOrders.push({
      _id: jobOrderId,
      code: `JO-${wc.code}-${String(n + 1).padStart(3, '0')}`,
      productId: job.productId,
      workCenterId,
      productionPlanId: null,
      targetQuantity: Math.max(1, Math.round((IDEAL_COUNT * (end - job.start)) / MINUTE)),
      plannedStartAt: at(job.start),
      dueAt: at(job.start + 4 * 60 * MINUTE),
      startTime: at(job.start),
      endTime: job.end === null ? null : at(job.end),
      description: null,
      props: {},
      createdBy: adminId,
      updatedBy: null,
      startedBy: adminId,
      endedBy: job.end === null ? null : adminId,
      createdAt: at(job.start - 60 * MINUTE),
      updatedAt: at(end),
      __v: 0,
    })
    // Scrap whose reason affects OEE and scrap whose reason does not, then an adjustment at the end
    const entries: Array<[number, number, ObjectId, number]> = [
      [30, 40, reasons.defect, 0.01],
      [60, 70, reasons.test, 0.005],
    ]
    for (const [from, to, reasonId, share] of entries) {
      if (job.start + to * MINUTE > end) continue
      scrap.push({
        jobOrderId,
        workCenterId,
        productId: job.productId,
        shiftId: job.shiftId,
        amount: Math.max(1, Math.round(produced * share)),
        startTime: at(job.start + from * MINUTE),
        endTime: at(job.start + to * MINUTE),
        reasonId,
        description: null,
        props: {},
        createdBy: adminId,
        updatedBy: null,
        createdAt: at(job.start + to * MINUTE),
        updatedAt: at(job.start + to * MINUTE),
        __v: 0,
      })
    }
    if (job.end !== null) {
      adjustments.push({
        jobOrderId,
        workCenterId,
        productId: job.productId,
        shiftId: job.shiftId,
        amount: 3,
        time: at(job.end - 5 * MINUTE),
        reason: 'Recount',
        description: null,
        createdBy: adminId,
        updatedBy: null,
        createdAt: at(job.end),
        updatedAt: at(job.end),
        __v: 0,
      })
    }
  })

  return { jobOrders, scrap, adjustments, planned, unplanned, samples, lastEnded }
}

async function insertAll(db: Db, collection: string, docs: Document[]) {
  for (let i = 0; i < docs.length; i += 10_000) {
    await db.collection(collection).insertMany(docs.slice(i, i + 10_000), { ordered: false })
  }
}

// A collection the service creates at its start (its indexes); one missing means the seed writes
// where the service does not read
async function expectCollections(db: Db, names: string[]) {
  const present = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name),
  )
  const missing = names.filter(name => !present.has(name))
  if (missing.length > 0) throw new Error(`${db.databaseName} has no ${missing.join(', ')}`)
}

/**
 * A plant of `workCenters` physical work centers with 30 days of history, for the measurements:
 * - through the public API: three 8-hour shifts every work center runs, the reasons, units and
 *   products, each work center with its tags and two standards, a virtual work center over the first
 *   three, and operators checked in, one for four machines;
 * - written straight into the services' databases, since the API cannot backdate 30 days of it in
 *   reasonable time: every shift's two job orders, its planned break, a 3-minute stop every 30
 *   minutes of job time, scrap with reasons that do and do not affect OEE, an adjustment per ended job
 *   order, and the counter or speed samples of every job order, a reading a minute stored when it
 *   changed, as ingestion stores them.
 * The documents carry every field the services' schemas give them; telemetry's answer for one ended
 * job order is checked against the counter written for it.
 */
export async function seedHistory(api: Api, workCenters: number): Promise<SeededHistory> {
  const durationsMs: Record<string, number> = {}
  let mark = performance.now()
  const lap = (name: string) => {
    const t = performance.now()
    durationsMs[name] = Math.round(t - mark)
    mark = t
  }

  const now = Math.floor(Date.now() / MINUTE) * MINUTE
  const shiftStart = now - INTO_SHIFT
  const run = now.toString(36).toUpperCase()
  const me = await api.get<{ _id: string }>('user', '/api/v1/users/me')

  const shiftIds = await Promise.all(
    [0, 1, 2].map(async s => {
      const start = plantClock(new Date(shiftStart + s * SHIFT))
      const end = plantClock(new Date(shiftStart + (s + 1) * SHIFT))
      const shift = await api.post<Created>('work-center', '/api/v1/shifts', {
        name: `${'ABC'[s]} ${run}`,
        startHour: start.hour,
        startMinute: start.minute,
        endHour: end.hour,
        endMinute: end.minute,
      })
      return shift._id
    }),
  )
  const reason = (code: string, name: string, usages: string[], affectsOee: boolean) =>
    api
      .post<Created>('performance', '/api/v1/reasons', {
        code: `${code}-${run}`,
        name: `${name} ${run}`,
        usages,
        affectsOee,
      })
      .then(r => new ObjectId(r._id))
  const [jam, waiting, pause, defect, test] = await Promise.all([
    reason('JAM', 'Jam', ['unplanned_stop'], true),
    reason('WAIT', 'Waiting for material', ['unplanned_stop'], false),
    reason('BREAK', 'Break', ['planned_stop'], false),
    reason('DEFECT', 'Defect', ['scrap'], true),
    reason('TEST', 'Test pieces', ['scrap'], false),
  ])
  const unit = (symbol: string) =>
    api.post<Created>('production', '/api/v1/uoms', {
      code: `${symbol.toUpperCase()}-${run}`,
      name: `${symbol} ${run}`,
      symbol,
    })
  const [pcs, metres] = await Promise.all([unit('pcs'), unit('m')])
  const product = (code: string, uomId: string) =>
    api
      .post<Created>('production', '/api/v1/products', {
        code: `${code}-${run}`,
        name: `${code} ${run}`,
        kind: 'finished',
        uomId,
      })
      .then(p => p._id)
  const pieces = await Promise.all([1, 2, 3, 4, 5, 6].map(k => product(`PART-${k}`, pcs._id)))
  const profiles = await Promise.all([1, 2].map(k => product(`PROFILE-${k}`, metres._id)))
  const tagType = await api.post<Created>('telemetry', '/api/v1/tag-types', {
    name: `Signals ${run}`,
  })
  const validFrom = new Date(shiftStart - (DAYS + 2) * DAY).toISOString()

  // One work center at a time: the creator's access to each new work center is granted in the user
  // service, and a request that loads the creator's access while another grant is being written
  // could see the access without it
  const created: HistoryWorkCenter[] = []
  for (let i = 0; i < workCenters; i++) {
    const code = `HS-${run}-${String(i + 1).padStart(3, '0')}`
    const deviceKey = code.toLowerCase()
    const speed = i % SPEED_EVERY === SPEED_EVERY - 1
    const tag = (behavior: string, nodeId: string) =>
      api.post<Created>('telemetry', '/api/v1/tags', {
        name: `${code} ${nodeId}`,
        tagTypeId: tagType._id,
        behavior,
        binding: { deviceKey, nodeId },
      })
    const [measured, runMode] = await Promise.all([
      speed ? tag('speed', 'speed') : tag('counter', 'strokes'),
      tag('binary', 'run'),
    ])
    const workCenter = await api.post<Created>('work-center', '/api/v1/work-centers', {
      code,
      name: code,
      type: 'physical',
      productivityMode: speed ? 'speed_based' : 'count_based',
      tagBindings: speed
        ? { runModeTagId: runMode._id, speedTagId: measured._id }
        : { runModeTagId: runMode._id, productionCounterTagId: measured._id },
      shiftIds,
    })
    const productIds: [string, string] = speed
      ? [profiles[i % 2] as string, profiles[(i + 1) % 2] as string]
      : [pieces[i % 6] as string, pieces[(i + 1) % 6] as string]
    await Promise.all(
      productIds.map(productId =>
        api.post('production', '/api/v1/product-standards', {
          productId,
          workCenterId: workCenter._id,
          validFrom,
          ...(speed
            ? { idealOutputPerMinute: IDEAL_SPEED, idealSpeed: IDEAL_SPEED }
            : { idealOutputPerMinute: IDEAL_COUNT, counterMultiplier: 1 }),
        }),
      ),
    )
    // 24 to 30 counts a minute: productivity 0.8 to 1.0
    created.push({
      id: workCenter._id,
      code,
      speed,
      tagId: measured._id,
      productIds,
      rate: 24 + 2 * (i % 4),
    })
  }
  const composed = created.slice(0, 3).map(wc => ({ workCenterId: wc.id }))
  const average = { rule: 'average', contributors: composed }
  const virtual = await api.post<Created>('work-center', '/api/v1/work-centers', {
    code: `HS-${run}-VIRTUAL`,
    name: `Virtual ${run}`,
    type: 'virtual',
    metricComposition: { availability: average, productivity: average, quality: average },
  })
  lap('structureMs')

  const role = await api.post<Created>('user', '/api/v1/roles', {
    name: `Operator ${run}`,
    permissions: ['accessOperatorPanel'],
  })
  const operators = await inChunks(
    Array.from({ length: Math.ceil(workCenters / MACHINES_PER_OPERATOR) }, (_, k) => k),
    8,
    k =>
      api.post<Created>('user', '/api/v1/users', {
        username: `op-${run}-${k}`.toLowerCase(),
        name: 'Operator',
        surname: `Line${k + 1}`,
        email: `op-${run}-${k}@e2e.test`.toLowerCase(),
        password: 'E2e-Operator-2026',
        isActivated: true,
        roles: [role._id],
        workCenterIds: [],
      }),
  )
  await inChunks(created, 8, (wc, i) =>
    api.post('work-center', `/api/v1/work-centers/${wc.id}/operators`, {
      operatorId: (operators[Math.floor(i / MACHINES_PER_OPERATOR)] as Created)._id,
      shiftId: shiftIds[0],
    }),
  )
  lap('operatorsMs')

  const client = await MongoClient.connect(inject('mongoUrl'))
  const counts: Record<string, number> = {
    workCenters,
    speedBased: created.filter(wc => wc.speed).length,
    operators: operators.length,
    jobOrders: 0,
    scrapEntries: 0,
    adjustments: 0,
    plannedStops: 0,
    unplannedStops: 0,
    samples: 0,
  }
  let check: { tagId: string; from: Date; to: Date; produced: number } | null = null
  try {
    const production = client.db('e2e-production')
    const performanceDb = client.db('e2e-performance')
    const telemetry = client.db('e2e-telemetry')
    await expectCollections(production, ['joborders', 'scrapentries', 'quantityadjustments'])
    await expectCollections(performanceDb, ['plannedstops', 'unplannedstops'])
    const ctx: Context = {
      now,
      shiftStart,
      shiftIds: shiftIds.map(id => new ObjectId(id)),
      adminId: new ObjectId(me._id),
      reasons: { jam, waiting, pause, defect, test },
    }
    await inChunks(created, 4, async (wc, i) => {
      const history = historyOf(wc, i, ctx)
      const samples = `tag_samples_${wc.tagId}`
      await Promise.all([
        insertAll(production, 'joborders', history.jobOrders),
        insertAll(production, 'scrapentries', history.scrap),
        insertAll(production, 'quantityadjustments', history.adjustments),
        insertAll(performanceDb, 'plannedstops', history.planned),
        insertAll(performanceDb, 'unplannedstops', history.unplanned),
        insertAll(telemetry, samples, history.samples),
      ])
      // The indexes telemetry gives a tag's collection (historian.repository.ts)
      await telemetry.collection(samples).createIndex({ occurredAt: 1 }, { name: 'occurredAt_1' })
      await telemetry
        .collection(samples)
        .createIndex(
          { occurredAt: 1 },
          { name: 'occurredAt_1_reset', partialFilterExpression: { reset: true } },
        )
      counts.jobOrders += history.jobOrders.length
      counts.scrapEntries += history.scrap.length
      counts.adjustments += history.adjustments.length
      counts.plannedStops += history.planned.length
      counts.unplannedStops += history.unplanned.length
      counts.samples += history.samples.length
      if (i === 0 && history.lastEnded) check = { tagId: wc.tagId, ...history.lastEnded }
    })
  } finally {
    await client.close()
  }
  lap('historyMs')

  // Telemetry reads the written counter as its ingestion would have stored it
  const expected = check as { tagId: string; from: Date; to: Date; produced: number } | null
  if (!expected) throw new Error('the first work center has no ended job order to check')
  const summary = await Api.internal().post<{ total: number }>(
    'telemetry',
    `/internal/v1/historian/${expected.tagId}/produced-summary`,
    { windows: [{ from: expected.from.toISOString(), to: expected.to.toISOString() }] },
  )
  if (summary.total !== expected.produced) {
    throw new Error(
      `telemetry counts ${summary.total} for the last ended job order of the first work center, the seed wrote ${expected.produced}`,
    )
  }

  return {
    workCenters: created,
    virtualWorkCenterId: virtual._id,
    now: new Date(now),
    shiftStart: new Date(shiftStart),
    counts,
    durationsMs,
  }
}
