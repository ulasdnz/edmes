import { Types } from 'mongoose'
import { describe, expect, it } from 'vitest'
import { jobOrderWindowsBatchSchema } from './job-order-windows.validators.js'
import { workCenterJobsBatchSchema } from './work-center-jobs.validators.js'

const id = () => new Types.ObjectId().toHexString()
const item = () => ({
  workCenterId: id(),
  from: '2026-10-28T06:00:00.000Z',
  to: '2026-10-28T14:00:00.000Z',
})

describe('jobOrderWindowsBatchSchema', () => {
  it('accepts 1 to 200 items', () => {
    expect(jobOrderWindowsBatchSchema.safeParse({ items: [item()] }).success).toBe(true)
    expect(
      jobOrderWindowsBatchSchema.safeParse({ items: Array.from({ length: 200 }, item) }).success,
    ).toBe(true)
  })

  it('rejects 0 and 201 items', () => {
    expect(jobOrderWindowsBatchSchema.safeParse({ items: [] }).success).toBe(false)
    expect(
      jobOrderWindowsBatchSchema.safeParse({ items: Array.from({ length: 201 }, item) }).success,
    ).toBe(false)
  })

  it('rejects offset-less and offset instants', () => {
    for (const from of [
      '2026-10-28T06:00:00',
      '2026-10-28 06:00:00',
      '2026-10-28T09:00:00+03:00',
    ]) {
      expect(jobOrderWindowsBatchSchema.safeParse({ items: [{ ...item(), from }] }).success).toBe(
        false,
      )
    }
  })

  it('rejects a range whose end is not after its start', () => {
    const same = '2026-10-28T06:00:00.000Z'
    expect(
      jobOrderWindowsBatchSchema.safeParse({ items: [{ ...item(), from: same, to: same }] })
        .success,
    ).toBe(false)
  })

  it('rejects a duplicate work center, an invalid id and unknown keys', () => {
    const one = item()
    expect(jobOrderWindowsBatchSchema.safeParse({ items: [one, one] }).success).toBe(false)
    expect(
      jobOrderWindowsBatchSchema.safeParse({ items: [{ ...item(), workCenterId: 'x' }] }).success,
    ).toBe(false)
    expect(jobOrderWindowsBatchSchema.safeParse({ items: [{ ...item(), extra: 1 }] }).success).toBe(
      false,
    )
  })
})

describe('workCenterJobsBatchSchema', () => {
  it('accepts 1 to 200 unique ids', () => {
    expect(workCenterJobsBatchSchema.safeParse({ workCenterIds: [id()] }).success).toBe(true)
    expect(
      workCenterJobsBatchSchema.safeParse({ workCenterIds: Array.from({ length: 200 }, id) })
        .success,
    ).toBe(true)
  })

  it('rejects 0 ids, 201 ids, duplicates and invalid ids', () => {
    const dup = id()
    expect(workCenterJobsBatchSchema.safeParse({ workCenterIds: [] }).success).toBe(false)
    expect(
      workCenterJobsBatchSchema.safeParse({ workCenterIds: Array.from({ length: 201 }, id) })
        .success,
    ).toBe(false)
    expect(workCenterJobsBatchSchema.safeParse({ workCenterIds: [dup, dup] }).success).toBe(false)
    expect(workCenterJobsBatchSchema.safeParse({ workCenterIds: ['nope'] }).success).toBe(false)
  })
})
