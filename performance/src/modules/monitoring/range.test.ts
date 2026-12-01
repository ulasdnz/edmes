import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ShiftOccurrence } from '../../lib/internal-api/shift.client.js'
import { bucketsOf, fixedBuckets, resolveRange, shiftBuckets } from './range.js'

// Istanbul is UTC+3 all year: 10:42 in the plant is 07:42Z
const at = (value: string) => new Date(value)
const iso = (d: Date) => d.toISOString()
const span = (b: { from: Date; to: Date }) => `${iso(b.from)}..${iso(b.to)}`
const occurrence = (startedAt: string, endsAt: string, name = 'Morning'): ShiftOccurrence => ({
  shiftId: 'ffffffffffffffffffffffff',
  name,
  startedAt: at(startedAt),
  endsAt: at(endsAt),
})
const rangeOf = (from: string, to: string, end = to) => ({
  from: at(from),
  to: at(to),
  end: at(end),
  live: true,
})

describe('resolveRange', () => {
  const now = at('2026-11-23T07:42:11.000Z')

  it('currentShift runs from the shift start to now floored to 30 s, ends with the shift, live', () => {
    const current = occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z')
    expect(resolveRange('currentShift', now, { current, previous: null })).toEqual({
      from: current.startedAt,
      to: at('2026-11-23T07:42:00.000Z'),
      end: current.endsAt,
      live: true,
    })
  })

  it('previousShift is the previous occurrence, closed, kept until the current shift ends', () => {
    const previous = occurrence('2026-11-22T11:00:00.000Z', '2026-11-22T19:00:00.000Z')
    const current = occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z')
    expect(resolveRange('previousShift', now, { current, previous })).toEqual({
      from: previous.startedAt,
      to: previous.endsAt,
      end: previous.endsAt,
      live: false,
      keepUntil: current.endsAt,
    })
    // With no shift now, nothing says until when it stays the previous one: it is not kept
    expect(
      resolveRange('previousShift', now, { current: null, previous })?.keepUntil,
    ).toBeUndefined()
  })

  it('currentShift and previousShift without the shift, or without shifts at all, give null', () => {
    const current = occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z')
    expect(resolveRange('currentShift', now, { current: null, previous: null })).toBeNull()
    expect(resolveRange('currentShift', now, null)).toBeNull()
    expect(resolveRange('previousShift', now, { current, previous: null })).toBeNull()
    expect(resolveRange('previousShift', now, null)).toBeNull()
  })

  it('today runs from plant midnight to now floored, ends at the next midnight, live', () => {
    const range = resolveRange('today', now, null)
    expect(range && [iso(range.from), iso(range.to), iso(range.end), range.live]).toEqual([
      '2026-11-22T21:00:00.000Z',
      '2026-11-23T07:42:00.000Z',
      '2026-11-23T21:00:00.000Z',
      true,
    ])
  })

  it('today at 01:30 plant time starts at the previous day 21:00Z', () => {
    const range = resolveRange('today', at('2026-11-22T22:30:10.000Z'), null)
    expect(range && iso(range.from)).toBe('2026-11-22T21:00:00.000Z')
    expect(range && iso(range.end)).toBe('2026-11-23T21:00:00.000Z')
  })

  it('today at 23:59 plant time still belongs to its own day, and 00:00 starts the next', () => {
    const late = resolveRange('today', at('2026-11-23T20:59:59.999Z'), null)
    expect(late && iso(late.from)).toBe('2026-11-22T21:00:00.000Z')
    const midnight = resolveRange('today', at('2026-11-23T21:00:00.000Z'), null)
    expect(midnight && iso(midnight.from)).toBe('2026-11-23T21:00:00.000Z')
    expect(midnight && iso(midnight.to)).toBe('2026-11-23T21:00:00.000Z')
  })

  it('yesterday is the previous plant day, closed, kept until the next plant midnight', () => {
    const range = resolveRange('yesterday', now, null)
    expect(
      range && [iso(range.from), iso(range.to), iso(range.end), range.live, range.keepUntil],
    ).toEqual([
      '2026-11-21T21:00:00.000Z',
      '2026-11-22T21:00:00.000Z',
      '2026-11-22T21:00:00.000Z',
      false,
      new Date('2026-11-23T21:00:00.000Z'),
    ])
  })

  it('last7Days starts at plant midnight six days ago, to now floored, ends at the next midnight', () => {
    const range = resolveRange('last7Days', now, null)
    expect(range && [iso(range.from), iso(range.to), iso(range.end), range.live]).toEqual([
      '2026-11-16T21:00:00.000Z',
      '2026-11-23T07:42:00.000Z',
      '2026-11-23T21:00:00.000Z',
      true,
    ])
  })

  it('last30Days starts at plant midnight 29 days ago', () => {
    const range = resolveRange('last30Days', now, null)
    expect(range && [iso(range.from), iso(range.to), iso(range.end), range.live]).toEqual([
      '2026-10-24T21:00:00.000Z',
      '2026-11-23T07:42:00.000Z',
      '2026-11-23T21:00:00.000Z',
      true,
    ])
  })

  it('floors to 30 s: 07:42:11 and 07:42:29 give the same to, 07:42:30 moves it', () => {
    const to = (value: string) => resolveRange('today', at(value), null)?.to.toISOString()
    expect(to('2026-11-23T07:42:11.000Z')).toBe('2026-11-23T07:42:00.000Z')
    expect(to('2026-11-23T07:42:29.999Z')).toBe('2026-11-23T07:42:00.000Z')
    expect(to('2026-11-23T07:42:30.000Z')).toBe('2026-11-23T07:42:30.000Z')
  })
})

describe('bucketsOf', () => {
  it('cuts plant clock hours, the first and the last clipped', () => {
    // 06:30-10:42 plant time
    const buckets = bucketsOf(
      rangeOf('2026-11-23T03:30:00.000Z', '2026-11-23T07:42:00.000Z'),
      'hour',
    )
    expect(buckets.map(span)).toEqual([
      '2026-11-23T03:30:00.000Z..2026-11-23T04:00:00.000Z',
      '2026-11-23T04:00:00.000Z..2026-11-23T05:00:00.000Z',
      '2026-11-23T05:00:00.000Z..2026-11-23T06:00:00.000Z',
      '2026-11-23T06:00:00.000Z..2026-11-23T07:00:00.000Z',
      '2026-11-23T07:00:00.000Z..2026-11-23T07:42:00.000Z',
    ])
  })

  it('a range shorter than one bucket is one clipped bucket', () => {
    const buckets = bucketsOf(
      rangeOf('2026-11-23T04:10:00.000Z', '2026-11-23T04:40:00.000Z'),
      'hour',
    )
    expect(buckets.map(span)).toEqual(['2026-11-23T04:10:00.000Z..2026-11-23T04:40:00.000Z'])
  })

  it('a range that ends exactly on an hour has no empty last bucket', () => {
    const buckets = bucketsOf(
      rangeOf('2026-11-23T04:00:00.000Z', '2026-11-23T06:00:00.000Z'),
      'hour',
    )
    expect(buckets).toHaveLength(2)
  })

  it('an empty range has no buckets', () => {
    const empty = rangeOf('2026-11-23T04:00:00.000Z', '2026-11-23T04:00:00.000Z')
    expect(bucketsOf(empty, 'hour')).toEqual([])
  })

  it('last7Days by day gives 7 buckets from plant midnight, the last partial', () => {
    const last7 = resolveRange('last7Days', at('2026-11-23T07:42:11.000Z'), null)
    const buckets = bucketsOf(last7 as NonNullable<typeof last7>, 'day')
    expect(buckets).toHaveLength(7)
    expect(buckets.map(b => iso(b.from))).toEqual([
      '2026-11-16T21:00:00.000Z',
      '2026-11-17T21:00:00.000Z',
      '2026-11-18T21:00:00.000Z',
      '2026-11-19T21:00:00.000Z',
      '2026-11-20T21:00:00.000Z',
      '2026-11-21T21:00:00.000Z',
      '2026-11-22T21:00:00.000Z',
    ])
    expect(iso(buckets[6]?.to as Date)).toBe('2026-11-23T07:42:00.000Z')
  })
})

describe('ranges in a zone with daylight saving time', () => {
  afterEach(() => {
    vi.doUnmock('../../config/index.js')
    vi.resetModules()
  })

  const inBerlin = async () => {
    vi.resetModules()
    vi.doMock('../../config/index.js', () => ({ config: { PLANT_TIMEZONE: 'Europe/Berlin' } }))
    return import('./range.js')
  }

  it('cuts days at plant midnight across the spring change: a 23-hour day', async () => {
    const { bucketsOf: days, resolveRange: resolve } = await inBerlin()
    // Berlin moves to summer time on 2026-03-29 at 02:00: the 28th is +01:00, the 30th +02:00
    const range = resolve('last7Days', new Date('2026-03-31T10:00:00.000Z'), null)
    const buckets = days(range as NonNullable<typeof range>, 'day')
    expect(buckets.map(b => b.from.toISOString())).toEqual([
      '2026-03-24T23:00:00.000Z',
      '2026-03-25T23:00:00.000Z',
      '2026-03-26T23:00:00.000Z',
      '2026-03-27T23:00:00.000Z',
      '2026-03-28T23:00:00.000Z',
      '2026-03-29T22:00:00.000Z',
      '2026-03-30T22:00:00.000Z',
    ])
    expect(buckets[5]?.from.getTime() - (buckets[4]?.from.getTime() ?? 0)).toBe(23 * 3_600_000)
  })

  it('today ends at the next plant midnight across the autumn change: a 25-hour day', async () => {
    const { resolveRange: resolve } = await inBerlin()
    const range = resolve('today', new Date('2026-10-25T10:00:00.000Z'), null)
    expect(range?.from.toISOString()).toBe('2026-10-24T22:00:00.000Z')
    expect(range?.end.toISOString()).toBe('2026-10-25T23:00:00.000Z')
  })

  it('cuts hours at plant clock hours', async () => {
    const { bucketsOf: hours } = await inBerlin()
    const buckets = hours(rangeOf('2026-11-23T05:30:00.000Z', '2026-11-23T07:10:00.000Z'), 'hour')
    expect(buckets.map(span)).toEqual([
      '2026-11-23T05:30:00.000Z..2026-11-23T06:00:00.000Z',
      '2026-11-23T06:00:00.000Z..2026-11-23T07:00:00.000Z',
      '2026-11-23T07:00:00.000Z..2026-11-23T07:10:00.000Z',
    ])
  })
})

describe('shiftBuckets', () => {
  // Ruling 57: the gap steps before the first occurrence and after the last appear here
  it('makes one bucket per occurrence, whatever its length, labelled with name and plant date', () => {
    const buckets = shiftBuckets(
      [
        occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z', 'Morning'),
        occurrence('2026-11-23T11:00:00.000Z', '2026-11-23T13:00:00.000Z', 'Short'),
      ],
      rangeOf('2026-11-22T21:00:00.000Z', '2026-11-23T21:00:00.000Z'),
    )
    expect(buckets.map(b => [iso(b.from), iso(b.to), b.label, b.outsideShifts])).toEqual([
      ['2026-11-22T21:00:00.000Z', '2026-11-23T03:00:00.000Z', '2026-11-23', true],
      ['2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z', 'Morning 2026-11-23', false],
      ['2026-11-23T11:00:00.000Z', '2026-11-23T13:00:00.000Z', 'Short 2026-11-23', false],
      ['2026-11-23T13:00:00.000Z', '2026-11-23T21:00:00.000Z', '2026-11-23', true],
    ])
  })

  // Ruling 57: the gap step after the night shift appears here
  it('a night shift 22:00-06:00 that started before the range starts its bucket at the range start', () => {
    // 22:00 plant time on the 22nd is 19:00Z; the range begins at the plant midnight of the 23rd
    const night = occurrence('2026-11-22T19:00:00.000Z', '2026-11-23T03:00:00.000Z', 'Night')
    const buckets = shiftBuckets(
      [night],
      rangeOf('2026-11-22T21:00:00.000Z', '2026-11-23T07:42:00.000Z'),
    )
    expect(buckets.map(b => [iso(b.from), iso(b.to), b.label, b.outsideShifts])).toEqual([
      ['2026-11-22T21:00:00.000Z', '2026-11-23T03:00:00.000Z', 'Night 2026-11-22', false],
      ['2026-11-23T03:00:00.000Z', '2026-11-23T07:42:00.000Z', '2026-11-23', true],
    ])
  })

  // Ruling 57: the gap step before the first occurrence appears here
  it('clips the last occurrence at the range end and drops one that starts after it', () => {
    const buckets = shiftBuckets(
      [
        occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z', 'Morning'),
        occurrence('2026-11-23T11:00:00.000Z', '2026-11-23T19:00:00.000Z', 'Later'),
      ],
      rangeOf('2026-11-22T21:00:00.000Z', '2026-11-23T07:42:00.000Z'),
    )
    expect(buckets.map(b => [iso(b.from), iso(b.to), b.outsideShifts])).toEqual([
      ['2026-11-22T21:00:00.000Z', '2026-11-23T03:00:00.000Z', true],
      ['2026-11-23T03:00:00.000Z', '2026-11-23T07:42:00.000Z', false],
    ])
  })

  it("[Ruling 57] each part of the range no occurrence covers is one step outside shifts, labelled with its start's plant date, even across midnight", () => {
    // The range starts at plant midnight of the 22nd; Morning is 06:00-14:00 plant time
    const buckets = shiftBuckets(
      [
        occurrence('2026-11-22T03:00:00.000Z', '2026-11-22T11:00:00.000Z', 'Morning'),
        occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z', 'Morning'),
      ],
      rangeOf('2026-11-21T21:00:00.000Z', '2026-11-23T07:42:00.000Z'),
    )
    expect(buckets.map(b => [iso(b.from), iso(b.to), b.label, b.outsideShifts])).toEqual([
      ['2026-11-21T21:00:00.000Z', '2026-11-22T03:00:00.000Z', '2026-11-22', true],
      ['2026-11-22T03:00:00.000Z', '2026-11-22T11:00:00.000Z', 'Morning 2026-11-22', false],
      // 14:00 on the 22nd to 06:00 on the 23rd: one step, labelled with the day it starts
      ['2026-11-22T11:00:00.000Z', '2026-11-23T03:00:00.000Z', '2026-11-22', true],
      ['2026-11-23T03:00:00.000Z', '2026-11-23T07:42:00.000Z', 'Morning 2026-11-23', false],
    ])
  })

  it('[Ruling 57] no occurrence in the range → the whole range is one step outside shifts', () => {
    const buckets = shiftBuckets(
      [],
      rangeOf('2026-11-21T21:00:00.000Z', '2026-11-23T07:42:00.000Z'),
    )
    expect(buckets.map(b => [iso(b.from), iso(b.to), b.label, b.outsideShifts])).toEqual([
      ['2026-11-21T21:00:00.000Z', '2026-11-23T07:42:00.000Z', '2026-11-22', true],
    ])
  })

  it('[Ruling 57] occurrences that touch or overlap leave no step between them, and the steps cover the range end to end', () => {
    const range = rangeOf('2026-11-22T21:00:00.000Z', '2026-11-23T21:00:00.000Z')
    const buckets = shiftBuckets(
      [
        occurrence('2026-11-23T03:00:00.000Z', '2026-11-23T11:00:00.000Z', 'Morning'),
        occurrence('2026-11-23T11:00:00.000Z', '2026-11-23T19:00:00.000Z', 'Evening'),
        occurrence('2026-11-23T10:00:00.000Z', '2026-11-23T12:00:00.000Z', 'Overlap'),
      ],
      range,
    )
    const gaps = buckets.filter(b => b.outsideShifts).map(b => [iso(b.from), iso(b.to)])
    expect(gaps).toEqual([
      ['2026-11-22T21:00:00.000Z', '2026-11-23T03:00:00.000Z'],
      ['2026-11-23T19:00:00.000Z', '2026-11-23T21:00:00.000Z'],
    ])
    expect(iso((buckets[0] as { from: Date }).from)).toBe(iso(range.from))
    expect(iso((buckets.at(-1) as { to: Date }).to)).toBe(iso(range.to))
  })
})

describe('fixedBuckets', () => {
  // The shift 06:00-14:00 plant time is 03:00Z-11:00Z
  const start = at('2026-11-23T03:00:00.000Z')
  const end = at('2026-11-23T11:00:00.000Z')

  it('cuts 20-minute steps for an 8 h shift: 14 whole buckets and the partial one at 10:42', () => {
    const buckets = fixedBuckets(start, end, at('2026-11-23T07:42:00.000Z'), 24)
    expect(buckets).toHaveLength(15)
    expect(span(buckets[0] as { from: Date; to: Date })).toBe(
      '2026-11-23T03:00:00.000Z..2026-11-23T03:20:00.000Z',
    )
    expect(span(buckets[13] as { from: Date; to: Date })).toBe(
      '2026-11-23T07:20:00.000Z..2026-11-23T07:40:00.000Z',
    )
    expect(span(buckets[14] as { from: Date; to: Date })).toBe(
      '2026-11-23T07:40:00.000Z..2026-11-23T07:42:00.000Z',
    )
  })

  it('a request one minute later keeps the first 14 buckets and only changes the last', () => {
    const first = fixedBuckets(start, end, at('2026-11-23T07:42:00.000Z'), 24)
    const second = fixedBuckets(start, end, at('2026-11-23T07:43:00.000Z'), 24)
    expect(second).toHaveLength(15)
    expect(second.slice(0, 14)).toEqual(first.slice(0, 14))
    expect(span(second[14] as { from: Date; to: Date })).toBe(
      '2026-11-23T07:40:00.000Z..2026-11-23T07:43:00.000Z',
    )
  })

  it('a 10 h shift cuts 25-minute steps', () => {
    const tenHoursEnd = at('2026-11-23T13:00:00.000Z')
    const buckets = fixedBuckets(start, tenHoursEnd, at('2026-11-23T07:42:00.000Z'), 24)
    expect(span(buckets[0] as { from: Date; to: Date })).toBe(
      '2026-11-23T03:00:00.000Z..2026-11-23T03:25:00.000Z',
    )
    expect(span(buckets[1] as { from: Date; to: Date })).toBe(
      '2026-11-23T03:25:00.000Z..2026-11-23T03:50:00.000Z',
    )
  })

  it('with to equal to end the last bucket is whole and ends at end, with no empty one after it', () => {
    const buckets = fixedBuckets(start, end, end, 24)
    expect(buckets).toHaveLength(24)
    expect(iso(buckets[23]?.to as Date)).toBe(iso(end))
  })

  it('to exactly on a step edge leaves no empty bucket', () => {
    const buckets = fixedBuckets(start, end, at('2026-11-23T03:40:00.000Z'), 24)
    expect(buckets).toHaveLength(2)
    expect(iso(buckets[1]?.to as Date)).toBe('2026-11-23T03:40:00.000Z')
  })

  it('a to inside the first step gives one partial bucket; a to at the start gives none', () => {
    expect(fixedBuckets(start, end, at('2026-11-23T03:05:00.000Z'), 24).map(span)).toEqual([
      '2026-11-23T03:00:00.000Z..2026-11-23T03:05:00.000Z',
    ])
    expect(fixedBuckets(start, end, start, 24)).toEqual([])
  })
})
