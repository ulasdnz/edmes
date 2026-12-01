// Provider side of the contracts with performance/src/lib/internal-api/work-center.client.ts and
// production/src/lib/internal-api.ts. Both consumers stub these endpoints in their own tests, so
// these tests call the real work-center app and assert the fields the consumers read.
import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import type { Express } from 'express'
import { Types } from 'mongoose'
import request from 'supertest'
import { beforeAll, describe, expect, it } from 'vitest'
import { initExpress } from '../../core/loaders/express.js'
import { OperatorCheckIn } from '../../modules/operators/operators.model.js'
import { Calendar } from '../../modules/schedule/schedule.model.js'
import { Shift } from '../../modules/shift/shift.model.js'
import WorkCenter from '../../modules/work-center/work-center.model.js'

const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN as string
const actor = new Types.ObjectId()

let app: Express
let seq = 0

beforeAll(async () => {
  app = await initExpress()
})

const getInternal = (path: string) =>
  request(app)
    .get(`/internal/v1${path}`)
    .set({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })

const createWorkCenter = (doc: Record<string, unknown>) =>
  WorkCenter.create({
    code: `WC-${++seq}`,
    name: `Work center ${seq}`,
    createdBy: actor,
    updatedBy: actor,
    ...doc,
  })

describe('GET /internal/v1/work-centers/:id (performance getById, production getWorkCenterInfo)', () => {
  it('returns the type, mode, status and counter tag performance reads for count based OEE', async () => {
    const runModeTagId = new Types.ObjectId()
    const productionCounterTagId = new Types.ObjectId()
    const workCenter = await createWorkCenter({
      type: 'physical',
      productivityMode: 'count_based',
      tagBindings: { runModeTagId, productionCounterTagId },
    })

    const res = await getInternal(`/work-centers/${workCenter.id}`)

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data).toMatchObject({
      _id: workCenter.id,
      type: 'physical',
      productivityMode: 'count_based',
      status: 'active',
      tagBindings: {
        runModeTagId: runModeTagId.toHexString(),
        productionCounterTagId: productionCounterTagId.toHexString(),
      },
    })
  })

  it('returns the speed tag performance reads for speed based OEE', async () => {
    const runModeTagId = new Types.ObjectId()
    const speedTagId = new Types.ObjectId()
    const workCenter = await createWorkCenter({
      type: 'physical',
      productivityMode: 'speed_based',
      tagBindings: { runModeTagId, speedTagId },
    })

    const res = await getInternal(`/work-centers/${workCenter.id}`)

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data).toMatchObject({
      productivityMode: 'speed_based',
      tagBindings: {
        runModeTagId: runModeTagId.toHexString(),
        speedTagId: speedTagId.toHexString(),
      },
    })
  })

  it('returns the metric composition of a virtual work center', async () => {
    const contributor = await createWorkCenter({
      type: 'physical',
      productivityMode: 'count_based',
      tagBindings: { runModeTagId: new Types.ObjectId() },
    })
    const rule = { rule: 'primary_work_center', contributors: [{ workCenterId: contributor._id }] }
    const virtual = await createWorkCenter({
      type: 'virtual',
      metricComposition: { availability: rule, productivity: rule, quality: rule },
    })

    const res = await getInternal(`/work-centers/${virtual.id}`)

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.type).toBe('virtual')
    expect(res.body.data.metricComposition.availability).toMatchObject({
      rule: 'primary_work_center',
      contributors: [expect.objectContaining({ workCenterId: contributor.id })],
    })
  })

  it('answers 404 for an unknown id', async () => {
    const res = await getInternal(`/work-centers/${new Types.ObjectId().toHexString()}`)
    expect(res.status).toBe(404)
  })
})

describe('GET /internal/v1/shifts/:id (production assertShiftExists)', () => {
  it('answers 200 for an existing shift and 404 for an unknown one', async () => {
    const shift = await Shift.create({
      name: 'Morning',
      startHour: 6,
      startMinute: 0,
      endHour: 14,
      endMinute: 0,
      createdBy: actor,
      updatedBy: actor,
    })

    const existing = await getInternal(`/shifts/${shift.id}`)
    const unknown = await getInternal(`/shifts/${new Types.ObjectId().toHexString()}`)

    expect(existing.status, JSON.stringify(existing.body.error)).toBe(200)
    expect(unknown.status).toBe(404)
  })
})

// ── Batch routes read by performance (work-center.client, shift.client, operators.client) ─────────

type Layer = {
  matchers?: Array<(p: string) => unknown>
  route?: { path: string }
  handle?: { stack?: Layer[] }
}

// Every route path of the routers mounted under `prefix`. The public router authenticates before it
// routes, so a request cannot tell a missing route from a rejected token.
const routePathsMountedAt = (prefix: string): string[] => {
  const paths: string[] = []
  const walk = (stack: Layer[]) => {
    for (const layer of stack) {
      if (layer.route) paths.push(layer.route.path)
      else if (layer.handle?.stack) walk(layer.handle.stack)
    }
  }
  const stack = (app as unknown as { router: { stack: Layer[] } }).router.stack
  for (const layer of stack) {
    if (layer.matchers?.[0]?.(`${prefix}/x`) && layer.handle?.stack) walk(layer.handle.stack)
  }
  return paths
}

const postInternal = (path: string, body: unknown) =>
  request(app)
    .post(`/internal/v1${path}`)
    .set({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })
    .send(body as object)

const BATCH_ROUTES = [
  ['/work-centers:batch', 'ids', {}],
  ['/work-centers/shifts:batch', 'workCenterIds', { at: '2026-11-23T04:42:00.000Z' }],
  [
    '/work-centers/shift-occurrences:batch',
    'workCenterIds',
    { from: '2026-11-16T00:00:00.000Z', to: '2026-11-17T00:00:00.000Z' },
  ],
  ['/operators/active:batch', 'workCenterIds', {}],
] as const

describe('batch routes read by performance', () => {
  it('answers the shapes performance parses', async () => {
    const morning = await Shift.create({
      name: 'Batch morning',
      startHour: 6,
      startMinute: 0,
      endHour: 14,
      endMinute: 0,
      createdBy: actor,
      updatedBy: actor,
    })
    const physical = await createWorkCenter({ type: 'physical', productivityMode: 'count_based' })
    const archived = await createWorkCenter({ type: 'physical', status: 'archived' })
    const virtual = await createWorkCenter({ type: 'virtual' })
    const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
    await Calendar.create({
      workCenterId: physical._id,
      validFrom: new Date('2026-11-01T00:00:00.000Z'),
      validTo: new Date('2027-12-31T00:00:00.000Z'),
      weeklyPattern: Object.fromEntries(weekdays.map(d => [d, [morning._id]])),
      createdBy: actor,
      updatedBy: actor,
    })
    const operatorId = new Types.ObjectId()
    await OperatorCheckIn.create({
      workCenterId: physical._id,
      operatorId,
      checkedInAt: new Date('2026-11-23T03:30:00.000Z'),
      createdBy: actor,
      updatedBy: actor,
    })
    const unknown = new Types.ObjectId().toHexString()

    const snapshots = await postInternal('/work-centers:batch', { ids: [physical.id, unknown] })
    const shifts = await postInternal('/work-centers/shifts:batch', {
      workCenterIds: [physical.id, virtual.id],
      at: '2026-11-23T04:42:00.000Z',
    })
    const occurrences = await postInternal('/work-centers/shift-occurrences:batch', {
      workCenterIds: [physical.id],
      from: '2026-11-23T00:00:00.000Z',
      to: '2026-11-24T00:00:00.000Z',
    })
    const operators = await postInternal('/operators/active:batch', {
      workCenterIds: [physical.id, virtual.id],
    })
    const activePhysical = await getInternal('/work-centers/active-physical')

    expect(snapshots.status, JSON.stringify(snapshots.body.error)).toBe(200)
    expect(snapshots.body.data[physical.id]).toMatchObject({
      _id: physical.id,
      code: physical.code,
      name: physical.name,
      type: 'physical',
      status: 'active',
      productivityMode: 'count_based',
    })
    expect(snapshots.body.data[unknown]).toBeNull()
    const occurrence = {
      shiftId: morning.id,
      name: 'Batch morning',
      startedAt: '2026-11-23T03:00:00.000Z',
      endsAt: '2026-11-23T11:00:00.000Z',
    }
    expect(shifts.status, JSON.stringify(shifts.body.error)).toBe(200)
    expect(shifts.body.data[physical.id].current).toEqual(occurrence)
    expect(shifts.body.data[physical.id].previous).toEqual({
      ...occurrence,
      startedAt: '2026-11-22T03:00:00.000Z',
      endsAt: '2026-11-22T11:00:00.000Z',
    })
    expect(shifts.body.data[virtual.id]).toEqual({ current: null, previous: null })
    expect(occurrences.status, JSON.stringify(occurrences.body.error)).toBe(200)
    expect(occurrences.body.data[physical.id]).toEqual([occurrence])
    expect(operators.status, JSON.stringify(operators.body.error)).toBe(200)
    expect(operators.body.data[physical.id]).toEqual([
      { operatorId: operatorId.toHexString(), checkedInAt: '2026-11-23T03:30:00.000Z' },
    ])
    expect(operators.body.data[virtual.id]).toEqual([])
    expect(activePhysical.status).toBe(200)
    expect(activePhysical.body.data).toEqual([physical.id])
    expect(activePhysical.body.data).not.toContain(archived.id)
  })

  it.each(BATCH_ROUTES)('answers 400 for %s with more than 200 ids', async (path, key, rest) => {
    const ids = Array.from({ length: 201 }, () => new Types.ObjectId().toHexString())

    const res = await postInternal(path, { [key]: ids, ...rest })

    expect(res.status).toBe(400)
  })

  it.each(BATCH_ROUTES)('accepts exactly 200 ids on %s', async (path, key, rest) => {
    const ids = Array.from({ length: 200 }, () => new Types.ObjectId().toHexString())

    const res = await postInternal(path, { [key]: ids, ...rest })

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
  })

  it.each(BATCH_ROUTES)('answers 400 for %s with a duplicate id', async (path, key, rest) => {
    const id = new Types.ObjectId().toHexString()

    const res = await postInternal(path, { [key]: [id, id], ...rest })

    expect(res.status).toBe(400)
  })

  it('answers 400 for a local datetime without the Z', async () => {
    const id = new Types.ObjectId().toHexString()

    const res = await postInternal('/work-centers/shifts:batch', {
      workCenterIds: [id],
      at: '2026-11-23T07:42:00',
    })

    expect(res.status).toBe(400)
  })

  it('exists only on the internal router', () => {
    const internalPaths = routePathsMountedAt('/internal/v1')
    const publicPaths = routePathsMountedAt('/api/v1')
    const paths = [
      '/work-centers:batch',
      '/work-centers/shifts:batch',
      '/work-centers/shift-occurrences:batch',
      '/operators/active:batch',
      '/work-centers/active-physical',
    ]

    for (const path of paths) {
      expect(internalPaths).toContain(path)
      expect(publicPaths).not.toContain(path)
    }
  })
})
