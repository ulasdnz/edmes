import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withRequestMetrics } from '../request-metrics.js'
import { sliceLimits } from '../slices.js'
import * as productionClient from './production.client.js'

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('findStartedJobOrders', () => {
  const from = new Date('2026-01-01T06:00:00.000Z')
  const to = new Date('2026-01-01T18:00:00.000Z')
  const wcId = 'aaaaaaaaaaaaaaaaaaaaaaaa'

  // The production provider contract test replays exactly this request.
  it('asks production for the job order windows of the work center in [from, to)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })

    await productionClient.findStartedJobOrders({ workCenterId: wcId, from, to })

    const url = new URL(fetchMock.mock.calls.at(-1)?.[0] as string)
    expect(url.pathname).toBe('/internal/v1/job-order-windows')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      workCenterId: wcId,
      from: from.toISOString(),
      to: to.toISOString(),
    })
  })

  it('maps each window and ends a running job order at the end of the range', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
            workCenterId: wcId,
            productId: 'cccccccccccccccccccccccc',
            startTime: '2026-01-01T06:00:00.000Z',
            endTime: '2026-01-01T14:00:00.000Z',
          },
          {
            _id: 'dddddddddddddddddddddddd',
            workCenterId: wcId,
            productId: 'cccccccccccccccccccccccc',
            startTime: '2026-01-01T15:00:00.000Z',
            endTime: null,
          },
        ],
      }),
    })

    const result = await productionClient.findStartedJobOrders({ workCenterId: wcId, from, to })

    expect(result).toEqual([
      {
        jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        workCenterId: wcId,
        productId: 'cccccccccccccccccccccccc',
        start: new Date('2026-01-01T06:00:00.000Z'),
        end: new Date('2026-01-01T14:00:00.000Z'),
      },
      {
        jobOrderId: 'dddddddddddddddddddddddd',
        workCenterId: wcId,
        productId: 'cccccccccccccccccccccccc',
        start: new Date('2026-01-01T15:00:00.000Z'),
        end: to,
      },
    ])
  })

  it('reports production as unreachable instead of returning no job orders', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 })

    await expect(
      productionClient.findStartedJobOrders({ workCenterId: wcId, from, to }),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.production_unreachable' })
  })

  it('reports production as unreachable when the request cannot reach it', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'))

    await expect(
      productionClient.findStartedJobOrders({ workCenterId: wcId, from, to }),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.production_unreachable' })
  })
})

describe('findProductStandardTimelinesBatch', () => {
  it('returns the data map keyed by jobOrderId', async () => {
    const items = [
      {
        jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        workCenterId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        productId: 'cccccccccccccccccccccccc',
        from: new Date('2026-01-01T06:00:00Z'),
        to: new Date('2026-01-01T18:00:00Z'),
      },
    ]

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          items: [
            {
              jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
              standards: [
                {
                  _id: 'eeeeeeeeeeeeeeeeeeeeeeee',
                  validFrom: '2026-01-01T00:00:00.000Z',
                  idealOutputPerMinute: 10,
                  counterMultiplier: 1,
                  idealSpeed: null,
                },
              ],
              qualityFlags: [],
            },
          ],
        },
      }),
    })

    const result = await productionClient.findProductStandardTimelinesBatch(items)
    expect(result['bbbbbbbbbbbbbbbbbbbbbbbb']).toHaveLength(1)
    expect(result['bbbbbbbbbbbbbbbbbbbbbbbb'][0].idealOutputPerMinute).toBe(10)
  })

  it('reports production as unreachable instead of returning no standards', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 })

    await expect(
      productionClient.findProductStandardTimelinesBatch([
        {
          jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
          workCenterId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
          productId: 'cccccccccccccccccccccccc',
          from: new Date(),
          to: new Date(),
        },
      ]),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.production_unreachable' })
  })

  it('treats a 404 as production unreachable, not as no standards', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 })

    await expect(
      productionClient.findProductStandardTimelinesBatch([
        {
          jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
          workCenterId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
          productId: 'cccccccccccccccccccccccc',
          from: new Date(),
          to: new Date(),
        },
      ]),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.production_unreachable' })
  })
})

describe('findJobOrderRecordsBatch', () => {
  it('returns quantity adjustments and scrap entries keyed by jobOrderId', async () => {
    const items = [
      {
        jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        from: new Date('2026-01-01T06:00:00Z'),
        to: new Date('2026-01-01T18:00:00Z'),
      },
    ]

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          quantityAdjustmentsByJobOrderId: {
            bbbbbbbbbbbbbbbbbbbbbbbb: [{ _id: 'x', amount: -50, time: '2026-01-01T10:00:00Z' }],
          },
          scrapEntriesByJobOrderId: {
            bbbbbbbbbbbbbbbbbbbbbbbb: [],
          },
        },
      }),
    })

    const result = await productionClient.findJobOrderRecordsBatch({
      items,
      include: ['quantity_adjustments', 'scrap_entries'],
    })
    expect(result.quantityAdjustmentsByJobOrderId['bbbbbbbbbbbbbbbbbbbbbbbb']).toHaveLength(1)
    expect(result.scrapEntriesByJobOrderId['bbbbbbbbbbbbbbbbbbbbbbbb']).toHaveLength(0)
  })

  it('reports production as unreachable instead of returning no records', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 })

    await expect(
      productionClient.findJobOrderRecordsBatch({
        items: [
          {
            jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
            from: new Date(),
            to: new Date(),
          },
        ],
        include: ['quantity_adjustments'],
      }),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.production_unreachable' })
  })

  it('treats a 404 as production unreachable, not as no records', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 })

    await expect(
      productionClient.findJobOrderRecordsBatch({
        items: [{ jobOrderId: 'bbbbbbbbbbbbbbbbbbbbbbbb', from: new Date(), to: new Date() }],
        include: ['quantity_adjustments', 'scrap_entries'],
      }),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.production_unreachable' })
  })
})

const wcIds = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(24, '0'))
const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call]?.[1].body as string)
const sizesOf = (key: 'items' | 'workCenterIds') =>
  fetchMock.mock.calls.map(c => JSON.parse(c[1].body)[key].length)
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) })
const unreachable = { statusCode: 503, message: 'error.production_unreachable' }

describe('findWorkCenterJobs', () => {
  it('sends 450 ids in 3 parallel calls of at most 200 and merges the answers', async () => {
    const ids = wcIds(450)
    const inFlight: number[] = []
    let active = 0
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      active++
      inFlight.push(active)
      await Promise.resolve()
      active--
      const { workCenterIds } = JSON.parse(init.body) as { workCenterIds: string[] }
      return ok(
        Object.fromEntries(workCenterIds.map(id => [id, { running: null, lastEndedAt: null }])),
      )
    })

    const result = await productionClient.findWorkCenterJobs(ids)

    expect(sizesOf('workCenterIds')).toEqual([200, 200, 50])
    expect(Math.max(...inFlight)).toBe(3)
    expect(Object.keys(result).sort()).toEqual([...ids].sort())
    const url = new URL(fetchMock.mock.calls[0]?.[0] as string)
    expect(url.pathname).toBe('/internal/v1/work-center-jobs:batch')
  })

  it('parses the running job and the instants', async () => {
    const [wc] = wcIds(1) as [string]
    fetchMock.mockResolvedValueOnce(
      ok({
        [wc]: {
          running: {
            jobOrderId: 'b'.repeat(24),
            code: 'JO-1',
            productId: 'c'.repeat(24),
            productCode: 'P1',
            productName: 'Bracket',
            uom: 'pcs',
            targetQuantity: 40,
            plannedStartAt: '2026-10-28T05:00:00.000Z',
            dueAt: null,
            startTime: '2026-10-28T06:00:00.000Z',
          },
          lastEndedAt: '2026-10-27T10:00:00.000Z',
        },
      }),
    )

    const result = await productionClient.findWorkCenterJobs([wc])

    expect(result[wc]).toEqual({
      running: {
        jobOrderId: 'b'.repeat(24),
        code: 'JO-1',
        productId: 'c'.repeat(24),
        productCode: 'P1',
        productName: 'Bracket',
        uom: 'pcs',
        targetQuantity: 40,
        plannedStartAt: new Date('2026-10-28T05:00:00.000Z'),
        dueAt: null,
        startTime: new Date('2026-10-28T06:00:00.000Z'),
      },
      lastEndedAt: new Date('2026-10-27T10:00:00.000Z'),
    })
  })

  it('calls nothing for no ids', async () => {
    expect(await productionClient.findWorkCenterJobs([])).toEqual({})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails the whole call when one chunk fails', async () => {
    fetchMock
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce(ok({}))

    await expect(productionClient.findWorkCenterJobs(wcIds(450))).rejects.toMatchObject(unreachable)
  })

  it('treats a 404 as production unreachable, not as no running jobs', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 })

    await expect(productionClient.findWorkCenterJobs(wcIds(1))).rejects.toMatchObject(unreachable)
  })
})

describe('findJobWindowsBatch', () => {
  const from = new Date('2026-10-01T00:00:00.000Z')
  const to = new Date('2026-10-31T00:00:00.000Z')
  const itemsOf = (n: number) => wcIds(n).map(workCenterId => ({ workCenterId, from, to }))

  it('sends 450 items in 3 calls of at most 200 and merges the windows', async () => {
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { items } = JSON.parse(init.body) as { items: Array<{ workCenterId: string }> }
      return ok(Object.fromEntries(items.map(i => [i.workCenterId, []])))
    })

    const result = await productionClient.findJobWindowsBatch(itemsOf(450))

    expect(sizesOf('items')).toEqual([200, 200, 50])
    expect(Object.keys(result)).toHaveLength(450)
    expect(bodyOf(0).items[0]).toEqual({
      workCenterId: wcIds(1)[0],
      from: from.toISOString(),
      to: to.toISOString(),
    })
    expect(new URL(fetchMock.mock.calls[0]?.[0] as string).pathname).toBe(
      '/internal/v1/job-order-windows:batch',
    )
  })

  it('maps each window with its unit and ends a running job order at the end of its own range', async () => {
    const [wc] = wcIds(1) as [string]
    fetchMock.mockResolvedValueOnce(
      ok({
        [wc]: [
          {
            _id: 'b'.repeat(24),
            workCenterId: wc,
            productId: 'c'.repeat(24),
            uom: 'pcs',
            startTime: '2026-10-02T06:00:00.000Z',
            endTime: null,
          },
        ],
      }),
    )

    const result = await productionClient.findJobWindowsBatch([{ workCenterId: wc, from, to }])

    expect(result[wc]).toEqual([
      {
        jobOrderId: 'b'.repeat(24),
        workCenterId: wc,
        productId: 'c'.repeat(24),
        uom: 'pcs',
        start: new Date('2026-10-02T06:00:00.000Z'),
        end: to,
      },
    ])
  })

  it('fails the whole call when one chunk fails', async () => {
    fetchMock.mockResolvedValueOnce(ok({})).mockResolvedValueOnce({ ok: false, status: 500 })

    await expect(productionClient.findJobWindowsBatch(itemsOf(201))).rejects.toMatchObject(
      unreachable,
    )
  })

  it('treats a 404 as production unreachable, not as no windows', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 })

    await expect(productionClient.findJobWindowsBatch(itemsOf(1))).rejects.toMatchObject(
      unreachable,
    )
  })

  it('calls nothing for no items', async () => {
    expect(await productionClient.findJobWindowsBatch([])).toEqual({})
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('chunking of the existing batch reads', () => {
  const day = {
    from: new Date('2026-10-01T00:00:00.000Z'),
    to: new Date('2026-10-02T00:00:00.000Z'),
  }

  it('splits product standard timelines at the 500 items the route accepts', async () => {
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { items } = JSON.parse(init.body) as { items: Array<{ jobOrderId: string }> }
      return ok({
        items: items.map(i => ({ jobOrderId: i.jobOrderId, standards: [], qualityFlags: [] })),
      })
    })
    const items = wcIds(1200).map(id => ({
      jobOrderId: id,
      workCenterId: id,
      productId: id,
      ...day,
    }))

    const result = await productionClient.findProductStandardTimelinesBatch(items)

    expect(sizesOf('items')).toEqual([500, 500, 200])
    expect(Object.keys(result)).toHaveLength(1200)
  })

  it('splits job order records at the 500 items the route accepts and merges both lists', async () => {
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { items } = JSON.parse(init.body) as { items: Array<{ jobOrderId: string }> }
      const byId = Object.fromEntries(items.map(i => [i.jobOrderId, []]))
      return ok({ quantityAdjustmentsByJobOrderId: byId, scrapEntriesByJobOrderId: byId })
    })
    const items = wcIds(1200).map(jobOrderId => ({ jobOrderId, ...day }))

    const result = await productionClient.findJobOrderRecordsBatch({
      items,
      include: ['quantity_adjustments', 'scrap_entries'],
    })

    expect(sizesOf('items')).toEqual([500, 500, 200])
    expect(Object.keys(result.quantityAdjustmentsByJobOrderId)).toHaveLength(1200)
    expect(Object.keys(result.scrapEntriesByJobOrderId)).toHaveLength(1200)
  })

  // A last30Days chunk sends hundreds of these calls: building every body in one turn holds the loop
  it('[HIGH] builds the calls of a large batch in slices: waiting work runs before the last is sent', async () => {
    const measured = { ...sliceLimits }
    sliceLimits.ms = 0
    const order: string[] = []
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      order.push('call')
      const { items } = JSON.parse(init.body) as { items: Array<{ jobOrderId: string }> }
      const byId = Object.fromEntries(items.map(i => [i.jobOrderId, []]))
      return ok({ quantityAdjustmentsByJobOrderId: byId, scrapEntriesByJobOrderId: byId })
    })
    const items = wcIds(1200).map(jobOrderId => ({ jobOrderId, ...day }))
    setImmediate(() => order.push('waiting work'))

    try {
      const result = await productionClient.findJobOrderRecordsBatch({
        items,
        include: ['quantity_adjustments', 'scrap_entries'],
      })
      expect(Object.keys(result.scrapEntriesByJobOrderId)).toHaveLength(1200)
    } finally {
      Object.assign(sliceLimits, measured)
    }
    expect(order.filter(o => o === 'call')).toHaveLength(3)
    expect(order.indexOf('waiting work')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('waiting work')).toBeLessThan(order.lastIndexOf('call'))
  })
})

describe('request metrics', () => {
  it('counts every HTTP attempt, also a failed one, under production', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
    const window = { workCenterId: 'aaaaaaaaaaaaaaaaaaaaaaaa', from: new Date(), to: new Date() }

    const { metrics } = await withRequestMetrics(async () => {
      await productionClient.findStartedJobOrders(window)
      await productionClient.findStartedJobOrders(window).catch(() => undefined)
    })

    expect(metrics.downstreamCalls).toEqual({ production: 2 })
  })
})
