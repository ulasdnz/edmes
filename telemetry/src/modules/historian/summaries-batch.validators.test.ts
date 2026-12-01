import { describe, expect, it } from 'vitest'
import { summariesBatchSchema } from './summaries-batch.validators.js'

const ID_A = '65f000000000000000000001'
const ID_B = '65f000000000000000000002'
const window = { from: '2026-04-01T00:00:00.000Z', to: '2026-04-01T01:00:00.000Z' }

const items = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    tagId: i.toString(16).padStart(24, '0'),
    latest: true as const,
  }))

describe('summariesBatchSchema', () => {
  it('accepts exactly 200 items', () => {
    expect(summariesBatchSchema.safeParse({ items: items(200) }).success).toBe(true)
  })

  it('rejects 201 items', () => {
    expect(summariesBatchSchema.safeParse({ items: items(201) }).success).toBe(false)
  })

  it('rejects 0 items', () => {
    expect(summariesBatchSchema.safeParse({ items: [] }).success).toBe(false)
  })

  it('rejects a duplicate tagId', () => {
    const result = summariesBatchSchema.safeParse({
      items: [
        { tagId: ID_A, latest: true },
        { tagId: ID_B, latest: true },
        { tagId: ID_A, device: true },
      ],
    })
    expect(result.success).toBe(false)
  })

  it('rejects a window with from after to', () => {
    const result = summariesBatchSchema.safeParse({
      items: [{ tagId: ID_A, produced: [{ from: window.to, to: window.from }] }],
    })
    expect(result.success).toBe(false)
  })

  it('rejects a window with from equal to to', () => {
    const result = summariesBatchSchema.safeParse({
      items: [{ tagId: ID_A, speed: [{ from: window.from, to: window.from }] }],
    })
    expect(result.success).toBe(false)
  })

  it.each(['produced', 'speed'] as const)('rejects 501 windows in %s', key => {
    const result = summariesBatchSchema.safeParse({
      items: [{ tagId: ID_A, [key]: Array.from({ length: 501 }, () => window) }],
    })
    expect(result.success).toBe(false)
  })

  it.each(['produced', 'speed'] as const)('accepts exactly 500 windows in %s', key => {
    const result = summariesBatchSchema.safeParse({
      items: [{ tagId: ID_A, [key]: Array.from({ length: 500 }, () => window) }],
    })
    expect(result.success).toBe(true)
  })

  it.each([
    '2026-04-01T00:00:00',
    '2026-04-01 00:00:00',
    '2026-04-01T00:00:00+02:00',
  ])('rejects the instant %s without a trailing Z', instant => {
    const result = summariesBatchSchema.safeParse({
      items: [{ tagId: ID_A, produced: [{ from: instant, to: window.to }] }],
    })
    expect(result.success).toBe(false)
  })

  it('parses the instants of a window into Dates', () => {
    const parsed = summariesBatchSchema.parse({
      items: [{ tagId: ID_A, produced: [window], speed: [], latest: true, device: true }],
    })
    expect(parsed.items[0].produced?.[0]).toEqual({
      from: new Date(window.from),
      to: new Date(window.to),
    })
    expect(parsed.items[0].speed).toEqual([])
  })

  it('rejects a tagId that is not an object id', () => {
    const result = summariesBatchSchema.safeParse({ items: [{ tagId: 'nope', latest: true }] })
    expect(result.success).toBe(false)
  })
})
