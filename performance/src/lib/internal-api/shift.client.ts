import { cacheGet, cacheSet } from '../cache.js'
import { countCache } from '../request-metrics.js'
import {
  chunked,
  requestWorkCenter,
  WORK_CENTER_BATCH_LIMIT,
} from './work-center-request.client.js'

export interface ShiftOccurrence {
  shiftId: string
  name: string
  startedAt: Date
  endsAt: Date
}

export interface WorkCenterShifts {
  current: ShiftOccurrence | null
  previous: ShiftOccurrence | null
}

interface RawShiftOccurrence {
  shiftId: string
  name: string
  startedAt: string
  endsAt: string
}

interface RawWorkCenterShifts {
  current: RawShiftOccurrence | null
  previous: RawShiftOccurrence | null
}

const MAX_TTL_SECONDS = 300

// The current shift of every work center this process has read one for, until it ends. The pass
// loads' reserve for the current shift sums them (pass.cache.ts).
const knownCurrent = new Map<string, ShiftOccurrence>()

// The current shifts read so far that have not ended at `at`; the ended ones are dropped
export function currentShiftsKnown(at: Date): ShiftOccurrence[] {
  const known: ShiftOccurrence[] = []
  for (const [id, shift] of knownCurrent) {
    if (shift.endsAt.getTime() <= at.getTime()) knownCurrent.delete(id)
    else known.push(shift)
  }
  return known
}

// The current shift of the work center this process read last, while it has not ended at `at`
export function currentShiftKnown(workCenterId: string, at: Date): ShiftOccurrence | null {
  const shift = knownCurrent.get(workCenterId)
  return shift && shift.endsAt.getTime() > at.getTime() ? shift : null
}

// Tests start from a process that has read none
export function forgetCurrentShifts(): void {
  knownCurrent.clear()
}

const shiftKey = (workCenterId: string) => `shift:v1:${workCenterId}`

const toOccurrence = (raw: RawShiftOccurrence): ShiftOccurrence => ({
  shiftId: raw.shiftId,
  name: raw.name,
  startedAt: new Date(raw.startedAt),
  endsAt: new Date(raw.endsAt),
})

const toShifts = (raw: RawWorkCenterShifts): WorkCenterShifts => ({
  current: raw.current && toOccurrence(raw.current),
  previous: raw.previous && toOccurrence(raw.previous),
})

// A cached answer holds for any `at` inside its current shift, and for no other
const covers = (raw: RawWorkCenterShifts, at: Date): boolean =>
  raw.current !== null &&
  new Date(raw.current.startedAt).getTime() <= at.getTime() &&
  at.getTime() < new Date(raw.current.endsAt).getTime()

/**
 * The current and previous shift of many work centers at `at`. An answer with a current shift is
 * cached under `shift:v1:{id}` until the shift ends, at most 300 s; one without is not cached,
 * because nothing says when it stops being true. Ids not cached go in calls of at most 200, sent in
 * parallel; one failed call fails the whole one. Each current shift read is kept for
 * currentShiftsKnown until it ends.
 */
export async function getShifts(
  ids: string[],
  at: Date,
): Promise<Record<string, WorkCenterShifts>> {
  const result: Record<string, WorkCenterShifts> = {}
  const cached = await Promise.all(
    [...new Set(ids)].map(
      async id => [id, await cacheGet<RawWorkCenterShifts>(shiftKey(id))] as const,
    ),
  )
  const misses: string[] = []
  for (const [id, raw] of cached) {
    const hit = raw !== null && covers(raw, at)
    countCache(hit)
    if (hit) result[id] = toShifts(raw)
    else misses.push(id)
  }

  const answers = await Promise.all(
    chunked(misses, WORK_CENTER_BATCH_LIMIT).map(chunk =>
      requestWorkCenter<Record<string, RawWorkCenterShifts>>(
        '/internal/v1/work-centers/shifts:batch',
        { method: 'POST', body: JSON.stringify({ workCenterIds: chunk, at: at.toISOString() }) },
      ),
    ),
  )

  await Promise.all(
    answers.flatMap(answer =>
      Object.entries(answer).map(async ([id, raw]) => {
        result[id] = toShifts(raw)
        if (!raw.current) return
        const lifetimeMs = new Date(raw.current.endsAt).getTime() - Date.now()
        const ttl = Math.min(MAX_TTL_SECONDS, Math.ceil(lifetimeMs / 1000))
        if (ttl >= 1) await cacheSet(shiftKey(id), raw, ttl)
      }),
    ),
  )
  for (const [id, shifts] of Object.entries(result)) {
    if (shifts.current) knownCurrent.set(id, shifts.current)
    else knownCurrent.delete(id)
  }
  return result
}

/**
 * Every shift occurrence overlapping [from, to] of many work centers, in time order, not cached.
 * Ids beyond 200 go in further calls sent in parallel; one failed call fails the whole one.
 */
export async function getShiftOccurrences(
  ids: string[],
  from: Date,
  to: Date,
): Promise<Record<string, ShiftOccurrence[]>> {
  const answers = await Promise.all(
    chunked([...new Set(ids)], WORK_CENTER_BATCH_LIMIT).map(chunk =>
      requestWorkCenter<Record<string, RawShiftOccurrence[]>>(
        '/internal/v1/work-centers/shift-occurrences:batch',
        {
          method: 'POST',
          body: JSON.stringify({
            workCenterIds: chunk,
            from: from.toISOString(),
            to: to.toISOString(),
          }),
        },
      ),
    ),
  )

  const merged: Record<string, ShiftOccurrence[]> = {}
  for (const answer of answers) {
    for (const [id, occurrences] of Object.entries(answer)) {
      merged[id] = occurrences.map(toOccurrence)
    }
  }
  return merged
}
