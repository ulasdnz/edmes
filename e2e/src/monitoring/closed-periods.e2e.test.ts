import { describe, expect, it } from 'vitest'
import { eventually, loginAsAdmin } from '../support/api.js'
import { seedHistory } from '../support/seed-history.js'

// Closed periods kept until a change drops them (closed-period figures spec): a correction written
// to production after the fact reaches a closed day of the 30-day chart within 60 s, through the
// announcement it publishes and performance's drop, with the real services

type Chart = {
  series: Array<{
    uom: string | null
    buckets: Array<{ from: string; to: string; good: number; plan: number }>
  }>
}
type JobOrder = { _id: string; productId: string; startTime: string; endTime: string | null }

const DAY = 24 * 60 * 60_000

describe('closed periods kept, and corrected afterwards', () => {
  it('an adjustment and a backdated standard reach their closed day of the 30-day chart within 60 s', async () => {
    const { api } = await loginAsAdmin()
    const history = await seedHistory(api, 3)
    const wc = history.workCenters.find(w => !w.speed)
    if (!wc) throw new Error('no count-based work center seeded')
    const chart = () =>
      api.get<Chart>('performance', '/api/v1/monitoring/production?range=last30Days')
    // The figure of the plant day holding `at`, every unit summed
    const dayOf = (c: Chart, at: Date, field: 'good' | 'plan') =>
      c.series
        .flatMap(s => s.buckets)
        .filter(b => Date.parse(b.from) <= at.getTime() && at.getTime() < Date.parse(b.to))
        .reduce((sum, b) => sum + b[field], 0)

    // A job order that ended two days ago
    const from = new Date(history.now.getTime() - 3 * DAY).toISOString()
    const to = new Date(history.now.getTime() - 2 * DAY).toISOString()
    const [job] = await api.get<JobOrder[]>(
      'production',
      `/api/v1/job-orders?workCenterIds=${wc.id}&runtimeState=finished&startTimeFrom=${from}&startTimeTo=${to}&limit=1`,
    )
    if (!job?.endTime) throw new Error('no ended job order two days ago')
    const at = new Date(Date.parse(job.startTime) + 10 * 60_000)
    const [shift] = await api.get<Array<{ _id: string }>>('work-center', '/api/v1/shifts?limit=1')

    // The closed days are computed and kept
    const before = await chart()

    await api.post('production', '/api/v1/quantity-adjustments', {
      jobOrderId: job._id,
      shiftId: shift?._id,
      amount: 500,
      time: at.toISOString(),
    })
    const adjusted = await eventually(
      chart,
      c => Math.abs(dayOf(c, at, 'good') - dayOf(before, at, 'good') - 500) < 1e-6,
      60_000,
    )

    await api.post('production', '/api/v1/product-standards', {
      productId: job.productId,
      workCenterId: wc.id,
      validFrom: at.toISOString(),
      idealOutputPerMinute: 999,
      counterMultiplier: 1,
      backdateReason: 'e2e: a standard corrected after the fact',
    })
    await eventually(chart, c => dayOf(c, at, 'plan') > dayOf(adjusted, at, 'plan') + 1, 60_000)
    expect(dayOf(await chart(), at, 'good')).toBeCloseTo(dayOf(adjusted, at, 'good'), 6)
  }, 300_000)
})
