import { TZDate } from '@date-fns/tz'
import { config } from '../../config/index.js'
import type { ShiftOccurrence, WorkCenterShifts } from '../../lib/internal-api/shift.client.js'
import { mergeIntervals } from '../../utils/intervals.js'

export type RangeName =
  | 'currentShift'
  | 'previousShift'
  | 'today'
  | 'yesterday'
  | 'last7Days'
  | 'last30Days'

// `to` is the end of what has been measured, `end` the end of the period the range belongs to
export interface MonitoringRange {
  from: Date
  to: Date
  end: Date
  live: boolean
  // Until when a pass over the range, once closed, is kept (closed-period figures spec, section 3):
  // the moment the range stops naming that period. Only the closed ranges screens ask again have one.
  keepUntil?: Date
}

export interface Bucket {
  from: Date
  to: Date
}

const FLOOR_MS = 30_000
const HOUR_MS = 3_600_000

// Two requests within the same 30 s see the same `to`, so a cached answer is the same answer
export const floorToHalfMinute = (at: Date): Date =>
  new Date(Math.floor(at.getTime() / FLOOR_MS) * FLOOR_MS)

// Plant midnight of the day `dayOffset` days from the day `at` falls in
export const plantMidnightOf = (at: Date, dayOffset: number): Date => {
  const local = new TZDate(at, config.PLANT_TIMEZONE)
  return new Date(
    new TZDate(
      local.getFullYear(),
      local.getMonth(),
      local.getDate() + dayOffset,
      config.PLANT_TIMEZONE,
    ).getTime(),
  )
}

const live = (from: Date, now: Date, end: Date): MonitoringRange => ({
  from,
  to: floorToHalfMinute(now),
  end,
  live: true,
})

export function resolveRange(
  name: RangeName,
  now: Date,
  shifts: WorkCenterShifts | null,
): MonitoringRange | null {
  switch (name) {
    case 'currentShift':
      return shifts?.current ? live(shifts.current.startedAt, now, shifts.current.endsAt) : null
    case 'previousShift':
      return shifts?.previous
        ? {
            from: shifts.previous.startedAt,
            to: shifts.previous.endsAt,
            end: shifts.previous.endsAt,
            live: false,
            // The previous shift until the current one ends; with no shift now, it stays the previous
            // one until a shift starts, which the calendars do not say here
            ...(shifts.current ? { keepUntil: shifts.current.endsAt } : {}),
          }
        : null
    case 'today':
      return live(plantMidnightOf(now, 0), now, plantMidnightOf(now, 1))
    case 'yesterday': {
      const from = plantMidnightOf(now, -1)
      const end = plantMidnightOf(now, 0)
      return { from, to: end, end, live: false, keepUntil: plantMidnightOf(now, 1) }
    }
    case 'last7Days':
      return live(plantMidnightOf(now, -6), now, plantMidnightOf(now, 1))
    case 'last30Days':
      return live(plantMidnightOf(now, -29), now, plantMidnightOf(now, 1))
  }
}

// The start of the plant clock hour `at` falls in. Offsets are whole minutes, so an hour is a
// whole 3,600,000 ms from its start, also on a day the clock changes.
export const hourStart = (at: Date): Date => {
  const local = new TZDate(at, config.PLANT_TIMEZONE)
  const intoHourMs =
    local.getMinutes() * 60_000 + local.getSeconds() * 1000 + local.getMilliseconds()
  return new Date(at.getTime() - intoHourMs)
}

export function bucketsOf(range: MonitoringRange, step: 'hour' | 'day'): Bucket[] {
  const buckets: Bucket[] = []
  let from = range.from
  while (from.getTime() < range.to.getTime()) {
    const next =
      step === 'hour' ? new Date(hourStart(from).getTime() + HOUR_MS) : plantMidnightOf(from, 1)
    const to = next.getTime() < range.to.getTime() ? next : range.to
    buckets.push({ from, to })
    from = to
  }
  return buckets
}

// 2026-11-23, in the plant's calendar
const plantDate = (at: Date): string => {
  const local = new TZDate(at, config.PLANT_TIMEZONE)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`
}

export type ShiftBucket = Bucket & { label: string; outsideShifts: boolean }

/**
 * One bucket per occurrence, cut to the range and labelled with its name and plant date, and one
 * for each part of the range no occurrence covers (before the first, between two, after the last),
 * `outsideShifts`, labelled with the plant date it starts on (Ruling 57). Together they cover the
 * range, so production outside the shifts has a step and the steps add up to the period.
 */
export function shiftBuckets(
  occurrences: ShiftOccurrence[],
  range: MonitoringRange,
): ShiftBucket[] {
  const buckets: ShiftBucket[] = []
  for (const occurrence of occurrences) {
    const from =
      occurrence.startedAt.getTime() < range.from.getTime() ? range.from : occurrence.startedAt
    const to = occurrence.endsAt.getTime() > range.to.getTime() ? range.to : occurrence.endsAt
    if (from.getTime() >= to.getTime()) continue
    buckets.push({
      from,
      to,
      label: `${occurrence.name} ${plantDate(occurrence.startedAt)}`,
      outsideShifts: false,
    })
  }

  const gap = (from: Date, to: Date) => {
    if (from.getTime() < to.getTime()) {
      buckets.push({ from, to, label: plantDate(from), outsideShifts: true })
    }
  }
  let covered = range.from
  for (const shift of mergeIntervals(buckets.map(b => ({ start: b.from, end: b.to })))) {
    gap(covered, shift.start)
    covered = shift.end
  }
  gap(covered, range.to)
  return buckets.sort((a, b) => a.from.getTime() - b.from.getTime())
}

// `count` equal steps from `start`, each computed from `start` and never from the time elapsed, so
// a later request repeats every earlier whole bucket exactly and changes only the last one
export function fixedBuckets(start: Date, end: Date, to: Date, count: number): Bucket[] {
  const startMs = start.getTime()
  const spanMs = end.getTime() - startMs
  const buckets: Bucket[] = []
  for (let i = 0; i < count; i++) {
    const fromMs = startMs + Math.round((i * spanMs) / count)
    if (fromMs >= to.getTime()) break
    const toMs = startMs + Math.round(((i + 1) * spanMs) / count)
    buckets.push({ from: new Date(fromMs), to: new Date(Math.min(toMs, to.getTime())) })
  }
  return buckets
}
