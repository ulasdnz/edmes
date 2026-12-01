import type mongoose from 'mongoose'
import { aggregateHistorian, getHistorianCollection } from '../../ingestion/historian.repository.js'

interface CounterDoc {
  _id: unknown
  occurredAt: Date
  value: number
  prevValue: number | null
  prevTs: Date | null
  prev2Value: number | null
  reset: boolean
}

export interface ProducedWindowInput {
  from: Date
  to: Date
}

export type ProducedQualityFlag = 'missing_baseline' | 'counter_reset_observed' | 'samples_missing'

export interface ProducedWindowResult {
  from: Date
  to: Date
  value: number
  qualityFlags: ProducedQualityFlag[]
}

export interface ProducedMultiResult {
  windows: ProducedWindowResult[]
  total: number
}

const computeWindow = (
  from: Date,
  to: Date,
  first: CounterDoc | null,
  last: CounterDoc | null,
  resets: CounterDoc[],
  baseline: CounterDoc | null,
): ProducedWindowResult => {
  const flags: ProducedQualityFlag[] = []

  if (!first || !last) {
    flags.push('samples_missing')
    return { from, to, value: 0, qualityFlags: flags }
  }

  const resolvedOpening = first.prevValue ?? baseline?.value ?? null
  if (resolvedOpening == null) flags.push('missing_baseline')
  // A tag's first sample opens from its own value, so only the rise after it counts (Ruling 58)
  const openingValue = resolvedOpening ?? first.value

  let normalDelta: number
  if (String(first._id) === String(last._id)) {
    normalDelta = first.value - openingValue
  } else {
    const closingValue = Math.max(last.value, last.prevValue ?? last.value)
    normalDelta = closingValue - openingValue
  }

  let peakSum = 0
  let resetObserved = false
  // A reset sample follows the post-drop sample (prevTs): the drop lies in this window only when
  // that sample does. One exactly on `from` belongs to the window before, whose closing holds the
  // peak already.
  for (const d of resets) {
    if (d.prev2Value != null && d.prevTs != null && d.prevTs > from) {
      peakSum += d.prev2Value
      resetObserved = true
    }
  }
  if (resetObserved) flags.push('counter_reset_observed')

  return { from, to, value: normalDelta + peakSum, qualityFlags: flags }
}

export interface WindowReads {
  i: number
  first: CounterDoc[]
  last: CounterDoc[]
  resets: CounterDoc[]
  baseline: CounterDoc[]
}

// MongoDB does not document that the aggregate returns the windows in the order `$documents` lists
// them, so each window's reads go to the index `i` they carry. A window without reads, which the
// pipeline never gives, counts as one without samples and moves no other window.
export const placeWindowReads = (
  windows: ProducedWindowInput[],
  reads: WindowReads[],
  stats?: { documentsRead: number },
): ProducedWindowResult[] => {
  const results = windows.map(({ from, to }) => computeWindow(from, to, null, null, [], null))
  for (const { i, first, last, resets, baseline } of reads) {
    if (stats) {
      stats.documentsRead += first.length + last.length + resets.length + baseline.length
    }
    const { from, to } = windows[i]
    results[i] = computeWindow(
      from,
      to,
      first[0] ?? null,
      last[0] ?? null,
      resets,
      baseline[0] ?? null,
    )
  }
  return results
}

/**
 * Computes counter-based produced quantities for several windows of one tag.
 *
 * Per-window semantics: `(from, to]`. A sample landing exactly on a boundary belongs to the
 * previous window's closing value and to the next window's opening baseline, never to both
 * windows' in-window slice, so adjacent windows do not double-count the delta across it.
 * This differs from the project-wide `[from, to)` instant-filter convention on purpose:
 * counter delta is a stateful algorithm whose boundary handling is dictated by what produces
 * correct deltas.
 *
 * Each window costs a constant number of index seeks, not a read of every sample in it: the
 * first and the last sample of the window, the reset samples (the partial index
 * `occurredAt_1_reset` holds only those) and, only when the first sample has no `prevValue`, the
 * last sample at or before `from`, the baseline. All of them go to MongoDB in one aggregate
 * per tag: `$documents` lists the windows and a `$lookup` per read takes its bounds from the
 * window through `let`. `$expr` comparisons of a field with a constant use the index of the
 * `from` collection, and the plan is the same as the equivalent `find`s (the tests check
 * docsExamined). The pipeline has a fixed number of stages whatever the number of windows, so
 * the 1,000-stage limit of a pipeline never applies. The reads also run on a collection that
 * lacks the partial index, only slower. Windows may overlap; each is computed on its own.
 * A caller that wants the documents the queries returned passes `stats`, which gains their number.
 */
export const calculateProducedMulti = async (
  tagId: string,
  windows: ProducedWindowInput[],
  stats?: { documentsRead: number },
): Promise<ProducedMultiResult> => {
  if (windows.length === 0) return { windows: [], total: 0 }

  const collection = getHistorianCollection(tagId)
  const readOf = (as: string, steps: mongoose.mongo.Document[]) => ({
    $lookup: {
      from: collection.collectionName,
      let: { f: '$from', t: '$to' },
      pipeline: steps,
      as,
    },
  })
  const inWindow = {
    $match: {
      $expr: { $and: [{ $gt: ['$occurredAt', '$$f'] }, { $lte: ['$occurredAt', '$$t'] }] },
    },
  }

  const reads = await aggregateHistorian<WindowReads>([
    { $documents: windows.map(({ from, to }, i) => ({ i, from, to })) },
    readOf('first', [inWindow, { $sort: { occurredAt: 1 } }, { $limit: 1 }]),
    readOf('last', [inWindow, { $sort: { occurredAt: -1 } }, { $limit: 1 }]),
    readOf('resets', [{ $match: { reset: true } }, inWindow, { $sort: { occurredAt: 1 } }]),
    // The window needs a baseline only when its first sample has no `prevValue`; the lookup
    // matches nothing otherwise and reads no document
    {
      $set: {
        needsBaseline: {
          $and: [
            { $gt: [{ $size: '$first' }, 0] },
            { $eq: [{ $ifNull: [{ $arrayElemAt: ['$first.prevValue', 0] }, null] }, null] },
          ],
        },
      },
    },
    {
      $lookup: {
        from: collection.collectionName,
        let: { f: '$from', needed: '$needsBaseline' },
        pipeline: [
          {
            $match: {
              $expr: { $and: ['$$needed', { $lte: ['$occurredAt', '$$f'] }] },
            },
          },
          { $sort: { occurredAt: -1 } },
          { $limit: 1 },
        ],
        as: 'baseline',
      },
    },
  ])

  const results = placeWindowReads(windows, reads, stats)
  const total = results.reduce((sum, r) => sum + r.value, 0)
  return { windows: results, total }
}

export const calculateProduced = async (
  tagId: string,
  rangeStart: Date,
  rangeEnd: Date,
): Promise<number> => {
  const result = await calculateProducedMulti(tagId, [{ from: rangeStart, to: rangeEnd }])
  return result.windows[0]?.value ?? 0
}
