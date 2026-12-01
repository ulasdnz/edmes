import { config } from '../../config/index.js'
import { Calendar, DateException } from '../schedule/schedule.model.js'
import { weekdayShiftIds } from '../schedule/schedule.service.js'
import { Shift } from '../shift/shift.model.js'
import {
  addDays,
  computeOccurrenceDay,
  currentRunningOccurrence,
  occurrenceOnDay,
  type ShiftLike,
} from '../shift/shift.utils.js'
import WorkCenter from '../work-center/work-center.model.js'

export interface ShiftOccurrenceWire {
  shiftId: string
  name: string
  startedAt: string
  endsAt: string
}

export interface WorkCenterShiftsWire {
  current: ShiftOccurrenceWire | null
  previous: ShiftOccurrenceWire | null
}

type ShiftRecord = ShiftLike & { name: string }

interface Occurrence {
  shift: ShiftRecord
  startedAt: Date
  endedAt: Date
}

interface Schedule {
  defaultShiftIds: string[]
  calendars: Array<{ validFrom: Date; validTo: Date; weeklyPattern: unknown }>
  // localDate -> shift ids of the exception
  exceptions: Map<string, string[]>
}

interface LoadedSchedules {
  schedules: Map<string, Schedule>
  shifts: Map<string, ShiftRecord>
}

const MS_PER_DAY = 24 * 3600 * 1000

// The occurrence of a shift on a day, and the running occurrence of a shift at `at`, depend on the
// shift alone, not on the work center, and the plant time zone arithmetic under them is the costly
// part. Work centers share their shifts, so one call computes each of them once.
interface Memo {
  onDay: Map<string, { startedAt: Date; endedAt: Date }>
  running: Map<string, ReturnType<typeof currentRunningOccurrence>>
}

const newMemo = (): Memo => ({ onDay: new Map(), running: new Map() })

function memoOnDay(memo: Memo, shift: ShiftRecord, day: string) {
  const key = `${shift._id}|${day}`
  let found = memo.onDay.get(key)
  if (!found) {
    found = occurrenceOnDay(shift, day, config.PLANT_TIMEZONE)
    memo.onDay.set(key, found)
  }
  return found
}

const toWire = (o: Occurrence): ShiftOccurrenceWire => ({
  shiftId: String(o.shift._id),
  name: o.shift.name,
  startedAt: o.startedAt.toISOString(),
  endsAt: o.endedAt.toISOString(),
})

// Four queries whatever the number of work centers: work centers, calendars, exceptions, shifts.
// Everything after that is computed in memory with the occurrence functions of shift.utils.
async function loadSchedules(
  workCenterIds: string[],
  exceptionDates: { from?: string; to: string },
): Promise<LoadedSchedules> {
  const localDate: Record<string, string> = { $lte: exceptionDates.to }
  if (exceptionDates.from) localDate.$gte = exceptionDates.from

  const [workCenters, calendars, exceptions] = await Promise.all([
    WorkCenter.find({ _id: { $in: workCenterIds } })
      .select('_id shiftIds')
      .lean(),
    Calendar.find({ workCenterId: { $in: workCenterIds }, status: 'active' })
      .select('workCenterId validFrom validTo weeklyPattern')
      .lean(),
    DateException.find({ workCenterId: { $in: workCenterIds }, localDate })
      .select('workCenterId localDate shiftIds')
      .lean(),
  ])

  const schedules = new Map<string, Schedule>()
  const shiftIds = new Set<string>()
  const note = (ids: string[]) => {
    for (const id of ids) shiftIds.add(id)
    return ids
  }

  for (const wc of workCenters) {
    schedules.set(String(wc._id), {
      defaultShiftIds: note((wc.shiftIds ?? []).map(String)),
      calendars: [],
      exceptions: new Map(),
    })
  }
  for (const calendar of calendars) {
    const schedule = schedules.get(String(calendar.workCenterId))
    if (!schedule) continue
    for (const ids of Object.values(calendar.weeklyPattern ?? {})) {
      note((ids as unknown[]).map(String))
    }
    schedule.calendars.push({
      validFrom: calendar.validFrom,
      validTo: calendar.validTo,
      weeklyPattern: calendar.weeklyPattern,
    })
  }
  for (const exception of exceptions) {
    const schedule = schedules.get(String(exception.workCenterId))
    if (!schedule) continue
    schedule.exceptions.set(exception.localDate, note((exception.shiftIds ?? []).map(String)))
  }

  const shiftDocs = shiftIds.size
    ? await Shift.find({ _id: { $in: [...shiftIds] } })
        .select('name startHour startMinute endHour endMinute')
        .lean()
    : []
  const shifts = new Map<string, ShiftRecord>(shiftDocs.map(doc => [String(doc._id), doc]))
  return { schedules, shifts }
}

// The precedence of getEffectiveSchedule: a date exception, else the calendar covering the date,
// else the work center's default shifts
function shiftsOnDay(schedule: Schedule, day: string, shifts: Map<string, ShiftRecord>) {
  const exceptionIds = schedule.exceptions.get(day)
  let ids: string[]
  if (exceptionIds) {
    ids = exceptionIds
  } else {
    const dateObj = new Date(`${day}T00:00:00.000Z`)
    const calendar = schedule.calendars.find(c => c.validFrom <= dateObj && c.validTo >= dateObj)
    ids = calendar ? weekdayShiftIds(calendar.weeklyPattern, dateObj) : schedule.defaultShiftIds
  }
  return ids.map(id => shifts.get(id)).filter((s): s is ShiftRecord => s !== undefined)
}

function occurrencesOnDay(
  schedule: Schedule,
  day: string,
  shifts: Map<string, ShiftRecord>,
  memo: Memo,
): Occurrence[] {
  return shiftsOnDay(schedule, day, shifts).map(shift => ({
    shift,
    ...memoOnDay(memo, shift, day),
  }))
}

function currentOccurrence(
  schedule: Schedule,
  at: Date,
  shifts: Map<string, ShiftRecord>,
  memo: Memo,
): Occurrence | null {
  const today = computeOccurrenceDay(at, config.PLANT_TIMEZONE)
  let current: Occurrence | null = null
  // An overnight shift running now may belong to yesterday's schedule
  for (const day of [today, addDays(today, -1)]) {
    for (const shift of shiftsOnDay(schedule, day, shifts)) {
      const key = String(shift._id)
      if (!memo.running.has(key)) {
        memo.running.set(key, currentRunningOccurrence(shift, at, config.PLANT_TIMEZONE))
      }
      const running = memo.running.get(key)
      if (!running || running.occurrenceDay !== day) continue
      if (!current || running.startedAt > current.startedAt) {
        current = { shift, startedAt: running.startedAt, endedAt: running.endedAt }
      }
    }
  }
  return current
}

// The first date any calendar or exception of the work center covers, as a plant-local date; null
// when it has neither
function earliestScheduledDay(schedule: Schedule): string | null {
  const days: string[] = [...schedule.exceptions.keys()]
  for (const { validFrom } of schedule.calendars) {
    const midnight = Math.ceil(validFrom.getTime() / MS_PER_DAY) * MS_PER_DAY
    days.push(new Date(midnight).toISOString().slice(0, 10))
  }
  return days.length ? days.reduce((a, b) => (a < b ? a : b)) : null
}

// The latest occurrence that ended at or before `ref`, walking back one plant-local day at a time
// over the data already loaded
function previousOccurrence(
  schedule: Schedule,
  ref: Date,
  shifts: Map<string, ShiftRecord>,
  memo: Memo,
): Occurrence | null {
  const hasDefault = schedule.defaultShiftIds.some(id => shifts.has(id))
  const earliest = earliestScheduledDay(schedule)
  // Before its earliest calendar or exception a work center has only its default shifts
  const floor = hasDefault ? null : (earliest ?? '9999-12-31')

  let best: Occurrence | null = null
  // An occurrence of an earlier day than the one before the day of the best one ends before
  // the best one does, so the walk ends there
  let stopBelow: string | null = null
  let day = computeOccurrenceDay(ref, config.PLANT_TIMEZONE)
  while (true) {
    if (floor !== null && day < floor) break
    if (stopBelow !== null && day < stopBelow) break
    for (const occurrence of occurrencesOnDay(schedule, day, shifts, memo)) {
      if (occurrence.endedAt > ref) continue
      if (
        !best ||
        occurrence.endedAt > best.endedAt ||
        (occurrence.endedAt.getTime() === best.endedAt.getTime() &&
          occurrence.startedAt > best.startedAt)
      ) {
        best = occurrence
        if (stopBelow === null) stopBelow = addDays(day, -1)
      }
    }
    day = addDays(day, -1)
  }
  return best
}

export async function findShifts(
  workCenterIds: string[],
  at: Date,
): Promise<Record<string, WorkCenterShiftsWire>> {
  const { schedules, shifts } = await loadSchedules(workCenterIds, {
    to: computeOccurrenceDay(at, config.PLANT_TIMEZONE),
  })

  const memo = newMemo()
  const result: Record<string, WorkCenterShiftsWire> = {}
  for (const id of workCenterIds) {
    const schedule = schedules.get(id)
    if (!schedule) {
      result[id] = { current: null, previous: null }
      continue
    }
    const current = currentOccurrence(schedule, at, shifts, memo)
    const previous = previousOccurrence(schedule, current ? current.startedAt : at, shifts, memo)
    result[id] = {
      current: current && toWire(current),
      previous: previous && toWire(previous),
    }
  }
  return result
}

export async function findShiftOccurrences(
  workCenterIds: string[],
  from: Date,
  to: Date,
): Promise<Record<string, ShiftOccurrenceWire[]>> {
  const tz = config.PLANT_TIMEZONE
  // A shift that began the day before `from` can still run into the range
  const firstDay = addDays(computeOccurrenceDay(from, tz), -1)
  const lastDay = computeOccurrenceDay(to, tz)
  const { schedules, shifts } = await loadSchedules(workCenterIds, {
    from: firstDay,
    to: lastDay,
  })

  const memo = newMemo()
  const result: Record<string, ShiftOccurrenceWire[]> = {}
  for (const id of workCenterIds) {
    const schedule = schedules.get(id)
    const found: Occurrence[] = []
    if (schedule) {
      for (let day = firstDay; day <= lastDay; day = addDays(day, 1)) {
        for (const occurrence of occurrencesOnDay(schedule, day, shifts, memo)) {
          if (occurrence.endedAt > from && occurrence.startedAt < to) found.push(occurrence)
        }
      }
    }
    found.sort(
      (a, b) =>
        a.startedAt.getTime() - b.startedAt.getTime() ||
        String(a.shift._id).localeCompare(String(b.shift._id)),
    )
    result[id] = found.map(toWire)
  }
  return result
}
