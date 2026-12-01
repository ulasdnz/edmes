import { describe, expect, it } from 'vitest'
import type { ProductionSeries, WorkCenterEntry } from '../data/performance/monitoring-types'
import {
  biggestLoss,
  changeInPoints,
  cumulative,
  defaultUnit,
  isOverrun,
  jobFiguresCurrent,
  mostUrgent,
  nextPassBoundary,
  openStops,
  urgencyRank,
} from './monitoring'

const NOW = Date.parse('2026-11-23T07:42:11.000Z')
const PAST_END = '2026-11-23T07:00:00.000Z'
const FUTURE_END = '2026-11-23T09:00:00.000Z'

type State = 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'

function entry(
  workCenterId: string,
  code: string | null,
  state: State | null | undefined,
  stops?: {
    unplanned?: { reasonId: string | null; startAt: string }
    planned?: { plannedEndAt: string; startedAt: string }
  },
): WorkCenterEntry {
  const e: WorkCenterEntry = { workCenterId, code, name: code, errors: [] }
  if (state !== undefined) {
    e.state =
      state === null ? null : { value: state, since: null, asOf: '2026-11-23T07:42:00.000Z' }
  }
  if (stops) {
    e.stops = {
      unplanned: stops.unplanned
        ? {
            unplannedStopId: `u-${workCenterId}`,
            reasonId: stops.unplanned.reasonId,
            reasonName: null,
            source: 'manual',
            startAt: stops.unplanned.startAt,
          }
        : null,
      planned: stops.planned
        ? {
            plannedStopId: `p-${workCenterId}`,
            reasonId: 'r',
            reasonName: null,
            source: 'manual',
            startedAt: stops.planned.startedAt,
            plannedEndAt: stops.planned.plannedEndAt,
          }
        : null,
    }
  }
  return e
}

const unplannedNoReason = entry('1', 'INJ-02', 'unplanned_stop', {
  unplanned: { reasonId: null, startAt: '2026-11-23T07:10:00.000Z' },
})
const unplannedReason = entry('2', 'INJ-07', 'unplanned_stop', {
  unplanned: { reasonId: 'x', startAt: '2026-11-23T07:05:00.000Z' },
})
const plannedOverrun = entry('3', 'ASM-01', 'planned_stop', {
  planned: { startedAt: '2026-11-23T06:00:00.000Z', plannedEndAt: PAST_END },
})
const planned = entry('4', 'INJ-04', 'planned_stop', {
  planned: { startedAt: '2026-11-23T07:00:00.000Z', plannedEndAt: FUTURE_END },
})
const running = entry('5', 'CNC-01', 'running')
const idle = entry('6', 'CNC-02', 'idle')
const unknown = entry('7', 'CNC-03', null)
const absent = entry('8', 'CNC-04', undefined)

describe('urgencyRank', () => {
  it('ranks each group', () => {
    const all = [
      unplannedNoReason,
      unplannedReason,
      plannedOverrun,
      planned,
      running,
      idle,
      unknown,
      absent,
    ]
    expect(all.map(e => urgencyRank(e, NOW))).toEqual([0, 1, 2, 3, 4, 5, 6, 6])
  })

  it('is decided by the state, stale stops only refine', () => {
    const stale = entry('9', 'X', 'running', {
      unplanned: { reasonId: null, startAt: '2026-11-23T07:00:00.000Z' },
    })
    expect(urgencyRank(stale, NOW)).toBe(4)
  })

  it('treats a planned stop at exactly its end as not overrun', () => {
    const at = entry('9', 'X', 'planned_stop', {
      planned: { startedAt: PAST_END, plannedEndAt: '2026-11-23T07:42:11.000Z' },
    })
    expect(urgencyRank(at, NOW)).toBe(3)
    expect(urgencyRank(at, NOW + 1)).toBe(2)
  })
})

describe('isOverrun', () => {
  it('is false at exactly plannedEndAt and true a millisecond later', () => {
    const stop = { plannedEndAt: '2026-11-23T07:42:11.000Z' }
    expect(isOverrun(stop, NOW)).toBe(false)
    expect(isOverrun(stop, NOW + 1)).toBe(true)
  })
})

describe('mostUrgent', () => {
  const all = [unknown, idle, running, planned, plannedOverrun, unplannedReason, unplannedNoReason]

  it('orders by the canvas order', () => {
    expect(mostUrgent(all, NOW).map(e => e.code)).toEqual([
      'INJ-02',
      'INJ-07',
      'ASM-01',
      'INJ-04',
      'CNC-01',
      'CNC-02',
      'CNC-03',
    ])
  })

  it('keeps 8 of 10', () => {
    const ten = Array.from({ length: 10 }, (_, i) => entry(`w${i}`, `R-${i}`, 'running'))
    const result = mostUrgent(ten, NOW)
    expect(result).toHaveLength(8)
    expect(result.map(e => e.code)).toEqual(ten.slice(0, 8).map(e => e.code))
  })

  it('keeps all of 8 or fewer', () => {
    expect(mostUrgent(all.slice(0, 3), NOW)).toHaveLength(3)
    const eight = Array.from({ length: 8 }, (_, i) => entry(`w${i}`, `R-${i}`, 'idle'))
    expect(mostUrgent(eight, NOW)).toHaveLength(8)
  })

  it('breaks ties by code, null codes last, then workCenterId', () => {
    const b = entry('b', 'B-1', 'running')
    const a = entry('a', 'A-1', 'running')
    const n2 = entry('n2', null, 'running')
    const n1 = entry('n1', null, 'running')
    const same2 = entry('z2', 'C-1', 'running')
    const same1 = entry('z1', 'C-1', 'running')
    expect(mostUrgent([n2, b, same2, n1, a, same1], NOW).map(e => e.workCenterId)).toEqual([
      'a',
      'b',
      'z1',
      'z2',
      'n1',
      'n2',
    ])
  })

  it('does not mutate its input', () => {
    const input = [...all]
    mostUrgent(input, NOW)
    expect(input).toEqual(all)
  })
})

describe('figures', () => {
  it('biggestLoss picks the lowest factor', () => {
    expect(biggestLoss({ availability: 0.842, productivity: 0.881, quality: 0.963 })).toBe(
      'availability',
    )
    expect(biggestLoss({ availability: 0.9, productivity: 0.8, quality: 0.95 })).toBe(
      'productivity',
    )
    expect(biggestLoss({ availability: 0.9, productivity: 0.95, quality: 0.8 })).toBe('quality')
  })

  it('biggestLoss breaks ties availability, productivity, quality', () => {
    expect(biggestLoss({ availability: 0.8, productivity: 0.8, quality: 0.8 })).toBe('availability')
    expect(biggestLoss({ availability: 0.9, productivity: 0.8, quality: 0.8 })).toBe('productivity')
  })

  it('biggestLoss leaves out factors without a value', () => {
    expect(biggestLoss({ availability: 0.9, productivity: null, quality: 0.8 })).toBe('quality')
    expect(biggestLoss({ availability: 0.7, productivity: null, quality: null })).toBe(
      'availability',
    )
    expect(biggestLoss({ availability: null, productivity: null, quality: null })).toBeNull()
  })

  it('changeInPoints is the difference in points to one decimal', () => {
    expect(changeInPoints(0.714, 0.73)).toBe(-1.6)
    expect(changeInPoints(0.73, 0.714)).toBe(1.6)
  })

  it('cumulative sums running totals', () => {
    expect(cumulative([700, 800, 0])).toEqual([700, 1500, 1500])
    expect(cumulative([])).toEqual([])
  })

  function series(uom: string | null, planMinutes: number): ProductionSeries {
    return { uom, totals: { planMinutes } } as unknown as ProductionSeries
  }

  it('defaultUnit picks the unit with the most plan minutes', () => {
    expect(defaultUnit([series('pcs', 282), series('m', 300)])).toBe('m')
  })

  it('defaultUnit lets the first win a tie and returns null for none', () => {
    expect(defaultUnit([series('pcs', 300), series('m', 300)])).toBe('pcs')
    expect(defaultUnit([])).toBeNull()
  })

  function withFigures(startTime: string, asOf: string): WorkCenterEntry {
    return {
      workCenterId: 'w',
      code: 'W',
      name: 'W',
      job: { startTime },
      production: { asOf },
    } as unknown as WorkCenterEntry
  }

  it('jobFiguresCurrent is false when the pass was measured at or before the job start', () => {
    const start = '2026-11-23T07:00:00.000Z'
    expect(jobFiguresCurrent(withFigures(start, start))).toBe(false)
    expect(jobFiguresCurrent(withFigures(start, '2026-11-23T06:59:00.000Z'))).toBe(false)
    expect(jobFiguresCurrent(withFigures(start, '2026-11-23T07:00:01.000Z'))).toBe(true)
  })

  it('jobFiguresCurrent is true without a job or without production', () => {
    expect(jobFiguresCurrent(entry('1', 'A', 'running'))).toBe(true)
    expect(
      jobFiguresCurrent({
        workCenterId: 'w',
        code: null,
        name: null,
        job: { startTime: '2026-11-23T07:00:00.000Z' },
        production: null,
      } as unknown as WorkCenterEntry),
    ).toBe(true)
  })

  it('nextPassBoundary is the next 30 second boundary', () => {
    expect(nextPassBoundary(Date.parse('2026-11-23T07:42:11.000Z'))).toBe(
      Date.parse('2026-11-23T07:42:30.000Z'),
    )
    expect(nextPassBoundary(Date.parse('2026-11-23T07:42:30.000Z'))).toBe(
      Date.parse('2026-11-23T07:43:00.000Z'),
    )
  })
})

describe('openStops', () => {
  it('lists one item per open stop in urgency order, then by start', () => {
    const bothKinds = entry('10', 'MIX-01', 'unplanned_stop', {
      unplanned: { reasonId: 'x', startAt: '2026-11-23T07:00:00.000Z' },
      planned: { startedAt: '2026-11-23T06:30:00.000Z', plannedEndAt: FUTURE_END },
    })
    const plannedEarlier = entry('11', 'P-02', 'planned_stop', {
      planned: { startedAt: '2026-11-23T05:00:00.000Z', plannedEndAt: FUTURE_END },
    })
    const items = openStops(
      [
        planned,
        plannedOverrun,
        plannedEarlier,
        unplannedReason,
        unplannedNoReason,
        bothKinds,
        running,
      ],
      NOW,
    )
    expect(items.map(i => [i.entry.code, i.kind, i.startedAt])).toEqual([
      ['INJ-02', 'unplanned', '2026-11-23T07:10:00.000Z'],
      ['MIX-01', 'unplanned', '2026-11-23T07:00:00.000Z'],
      ['INJ-07', 'unplanned', '2026-11-23T07:05:00.000Z'],
      ['ASM-01', 'planned', '2026-11-23T06:00:00.000Z'],
      ['P-02', 'planned', '2026-11-23T05:00:00.000Z'],
      ['MIX-01', 'planned', '2026-11-23T06:30:00.000Z'],
      ['INJ-04', 'planned', '2026-11-23T07:00:00.000Z'],
    ])
  })

  it('has no item for an entry without stops', () => {
    expect(openStops([running, entry('1', 'A', 'idle', {})], NOW)).toEqual([])
  })
})
