import mongoose from 'mongoose'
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
 *
 * The seeks of all windows go to MongoDB in one aggregate per tag: `$documents` lists each
 * distinct edge once (neighbouring windows share edges) and one `$lookup` takes the last sample at
 * or before it through `let`. An `$expr` comparison of a field with a constant uses the index of
 * the `from` collection, so each edge is one index seek (the tests check docsExamined). The
 * pipeline has a fixed number of stages whatever the number of windows, so the 1,000-stage limit
 * of a pipeline never applies.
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

  const edges = [...new Set(windows.flatMap(({ from, to }) => [from.getTime(), to.getTime()]))]
  const reads = await mongoose.connection
    .db!.aggregate<{ t: Date; last: SpeedPoint[] }>([
      { $documents: edges.map(t => ({ t: new Date(t) })) },
      {
        $lookup: {
          from: collection.collectionName,
          let: { t: '$t' },
          pipeline: [
            { $match: { $expr: { $lte: ['$occurredAt', '$$t'] } } },
            { $sort: { occurredAt: -1 } },
            { $limit: 1 },
            { $project: { _id: 0, occurredAt: 1, value: 1, cumArea: 1, seq: 1 } },
          ],
          as: 'last',
        },
      },
    ])
    .toArray()

  const pointAt = new Map<number, SpeedPoint | null>()
  for (const { t, last } of reads) {
    pointAt.set(t.getTime(), last[0] ?? null)
    if (stats) stats.documentsRead += last.length
  }
  const lastAtOrBefore = (t: Date) => pointAt.get(t.getTime()) ?? null

  const areaAt = (point: SpeedPoint | null, t: Date) =>
    point ? point.cumArea + point.value * (t.getTime() - point.occurredAt.getTime()) : 0

  const results = windows.map(({ from, to }): SpeedWindowResult => {
    const atTo = lastAtOrBefore(to)
    const atFrom = lastAtOrBefore(from)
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
  })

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
