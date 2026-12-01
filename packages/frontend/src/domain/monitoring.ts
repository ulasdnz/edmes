import type { ProductionSeries, WorkCenterEntry } from '../data/performance/monitoring-types'

const PASS_INTERVAL_MS = 30_000

export function isOverrun(planned: { plannedEndAt: string }, nowMs: number): boolean {
  return nowMs > Date.parse(planned.plannedEndAt)
}

export function urgencyRank(entry: WorkCenterEntry, nowMs: number): number {
  switch (entry.state?.value) {
    case 'unplanned_stop':
      return entry.stops?.unplanned?.reasonId === null ? 0 : 1
    case 'planned_stop':
      return entry.stops?.planned && isOverrun(entry.stops.planned, nowMs) ? 2 : 3
    case 'running':
      return 4
    case 'idle':
      return 5
    default:
      return 6
  }
}

function compareCode(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a.localeCompare(b)
}

export function mostUrgent(
  entries: readonly WorkCenterEntry[],
  nowMs: number,
  limit = 8,
): WorkCenterEntry[] {
  return entries
    .map(entry => ({ entry, rank: urgencyRank(entry, nowMs) }))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        compareCode(a.entry.code, b.entry.code) ||
        a.entry.workCenterId.localeCompare(b.entry.workCenterId),
    )
    .slice(0, limit)
    .map(({ entry }) => entry)
}

export function biggestLoss(r: {
  availability: number | null
  productivity: number | null
  quality: number | null
}): 'availability' | 'productivity' | 'quality' | null {
  let loss: 'availability' | 'productivity' | 'quality' | null = null
  let lowest = Number.POSITIVE_INFINITY
  for (const factor of ['availability', 'productivity', 'quality'] as const) {
    const value = r[factor]
    if (value !== null && value < lowest) {
      lowest = value
      loss = factor
    }
  }
  return loss
}

export function changeInPoints(current: number, previous: number): number {
  return Math.round((current - previous) * 1000) / 10
}

export function cumulative(values: readonly number[]): number[] {
  let sum = 0
  return values.map(value => {
    sum += value
    return sum
  })
}

export function defaultUnit(series: readonly ProductionSeries[]): string | null {
  let best: ProductionSeries | undefined
  for (const s of series) {
    if (!best || s.totals.planMinutes > best.totals.planMinutes) best = s
  }
  return best?.uom ?? null
}

export function jobFiguresCurrent(entry: WorkCenterEntry): boolean {
  if (!entry.job || !entry.production) return true
  return Date.parse(entry.production.asOf) > Date.parse(entry.job.startTime)
}

export function nextPassBoundary(nowMs: number): number {
  return Math.floor(nowMs / PASS_INTERVAL_MS) * PASS_INTERVAL_MS + PASS_INTERVAL_MS
}

export function openStops(
  entries: readonly WorkCenterEntry[],
  nowMs: number,
): Array<{ entry: WorkCenterEntry; kind: 'unplanned' | 'planned'; startedAt: string }> {
  const items: Array<{
    entry: WorkCenterEntry
    kind: 'unplanned' | 'planned'
    startedAt: string
    group: number
  }> = []
  for (const entry of entries) {
    const unplanned = entry.stops?.unplanned
    if (unplanned) {
      items.push({
        entry,
        kind: 'unplanned',
        startedAt: unplanned.startAt,
        group: unplanned.reasonId === null ? 0 : 1,
      })
    }
    const planned = entry.stops?.planned
    if (planned) {
      items.push({
        entry,
        kind: 'planned',
        startedAt: planned.startedAt,
        group: isOverrun(planned, nowMs) ? 2 : 3,
      })
    }
  }
  return items
    .sort(
      (a, b) =>
        a.group - b.group ||
        Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
        compareCode(a.entry.code, b.entry.code),
    )
    .map(({ entry, kind, startedAt }) => ({ entry, kind, startedAt }))
}
