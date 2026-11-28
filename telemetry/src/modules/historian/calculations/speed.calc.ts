import { getHistorianCollection } from '../../ingestion/historian.repository.js'

export interface SpeedWindowInput {
  from: Date
  to: Date
}

export interface SpeedWindowResult {
  from: Date
  to: Date
  durationMs: number
  timeWeightedAverage: number
  valueArea: number
  sampleCount: number
}

export interface SpeedMultiResult {
  windows: SpeedWindowResult[]
  total: {
    durationMs: number
    timeWeightedAverage: number
    valueArea: number
  }
}

interface SpeedPoint {
  occurredAt: Date
  value: number
  cumArea: number
  seq: number
}

const emptyWindow = (from: Date, to: Date): SpeedWindowResult => ({
  from,
  to,
  durationMs: 0,
  timeWeightedAverage: 0,
  valueArea: 0,
  sampleCount: 0,
})

/**
 * Computes time-weighted speed averages across multiple windows in one round trip.
 *
 * Ingestion stores on every sample the running integral `cumArea` (value x milliseconds from
 * the tag's first sample) and its place in the chain `seq`. A window `[from, to]` then needs only
 * the last sample at or before each edge, two index seeks that read one document each, however
 * long the window is:
 *
 * - `A(t) = s.cumArea + s.value x (t - s.occurredAt)` for the last sample `s` at or before `t`,
 *   and 0 where there is none. The window's `valueArea` is `A(to) - A(from)`.
 * - `sampleCount` is `seq(last <= to) - seq(last < from)`. `seq` counts one per stored sample, so
 *   when the last sample at or before `from` lies exactly on it, that sample is the one dropped.
 * - A window with no sample at or before `to` has no speed to report: its duration counts as 0.
 *
 * A sample on `from` opens the integral with its own value, one on `to` closes it.
 * A caller that wants the documents the queries returned passes `stats`, which gains their number.
 */
export const calculateSpeedAvgMulti = async (
  tagId: string,
  windows: SpeedWindowInput[],
  stats?: { documentsRead: number },
): Promise<SpeedMultiResult> => {
  if (windows.length === 0) {
    return { windows: [], total: { durationMs: 0, timeWeightedAverage: 0, valueArea: 0 } }
  }

  const collection = getHistorianCollection(tagId)

  // Neighbouring windows share edges, so each time is looked up once
  const lookups = new Map<number, Promise<SpeedPoint | null>>()
  const lastAtOrBefore = (t: Date) => {
    let lookup = lookups.get(t.getTime())
    if (!lookup) {
      lookup = collection
        .findOne<SpeedPoint>(
          { occurredAt: { $lte: t } },
          {
            sort: { occurredAt: -1 },
            projection: { _id: 0, occurredAt: 1, value: 1, cumArea: 1, seq: 1 },
          },
        )
        .then(point => {
          if (point && stats) stats.documentsRead++
          return point
        })
      lookups.set(t.getTime(), lookup)
    }
    return lookup
  }

  const areaAt = (point: SpeedPoint | null, t: Date) =>
    point ? point.cumArea + point.value * (t.getTime() - point.occurredAt.getTime()) : 0

  const results = await Promise.all(
    windows.map(async ({ from, to }): Promise<SpeedWindowResult> => {
      const [atTo, atFrom] = await Promise.all([lastAtOrBefore(to), lastAtOrBefore(from)])
      if (!atTo) return emptyWindow(from, to)

      const valueArea = areaAt(atTo, to) - areaAt(atFrom, from)
      const durationMs = to.getTime() - from.getTime()
      const seqBeforeFrom = atFrom
        ? atFrom.seq - (atFrom.occurredAt.getTime() === from.getTime() ? 1 : 0)
        : 0

      return {
        from,
        to,
        durationMs,
        valueArea,
        timeWeightedAverage: durationMs > 0 ? valueArea / durationMs : 0,
        sampleCount: atTo.seq - seqBeforeFrom,
      }
    }),
  )

  const totalDurationMs = results.reduce((s, r) => s + r.durationMs, 0)
  const totalValueArea = results.reduce((s, r) => s + r.valueArea, 0)
  const totalAvg = totalDurationMs > 0 ? totalValueArea / totalDurationMs : 0

  return {
    windows: results,
    total: {
      durationMs: totalDurationMs,
      timeWeightedAverage: totalAvg,
      valueArea: totalValueArea,
    },
  }
}

export const calculateSpeedAvg = async (
  tagId: string,
  rangeStart: Date,
  rangeEnd: Date,
): Promise<{ totalArea: number; weightedAvg: number; durationSec: number }> => {
  const result = await calculateSpeedAvgMulti(tagId, [{ from: rangeStart, to: rangeEnd }])
  const w = result.windows[0]
  if (!w) return { totalArea: 0, weightedAvg: 0, durationSec: 0 }
  return {
    totalArea: w.valueArea / 1000,
    weightedAvg: w.timeWeightedAverage,
    durationSec: w.durationMs / 1000,
  }
}
