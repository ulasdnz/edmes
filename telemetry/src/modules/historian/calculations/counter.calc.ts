import { getHistorianCollection } from '../../ingestion/historian.repository.js'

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
  const openingValue = resolvedOpening ?? 0

  let normalDelta: number
  if (String(first._id) === String(last._id)) {
    normalDelta = first.value - openingValue
  } else {
    const closingValue = Math.max(last.value, last.prevValue ?? last.value)
    normalDelta = closingValue - openingValue
  }

  let peakSum = 0
  let resetObserved = false
  for (const d of resets) {
    if (d.prev2Value != null && d.prevTs != null && d.prevTs >= from) {
      peakSum += d.prev2Value
      resetObserved = true
    }
  }
  if (resetObserved) flags.push('counter_reset_observed')

  return { from, to, value: normalDelta + peakSum, qualityFlags: flags }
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
 * `occurredAt_1_reset` holds only those), and, only when the first sample has no `prevValue`,
 * the last sample at or before `from`. The queries also run on a collection that lacks the
 * partial index, only slower. Windows may overlap; each is computed on its own, in parallel.
 * A caller that wants the documents the queries returned passes `stats`, which gains their number.
 */
export const calculateProducedMulti = async (
  tagId: string,
  windows: ProducedWindowInput[],
  stats?: { documentsRead: number },
): Promise<ProducedMultiResult> => {
  if (windows.length === 0) return { windows: [], total: 0 }

  const collection = getHistorianCollection(tagId)

  const results = await Promise.all(
    windows.map(async ({ from, to }) => {
      const inWindow = { occurredAt: { $gt: from, $lte: to } }
      const [first, last, resets] = await Promise.all([
        collection.findOne<CounterDoc>(inWindow, { sort: { occurredAt: 1 } }),
        collection.findOne<CounterDoc>(inWindow, { sort: { occurredAt: -1 } }),
        collection
          .find<CounterDoc>({ ...inWindow, reset: true })
          .sort({ occurredAt: 1 })
          .toArray(),
      ])
      const baseline =
        first && first.prevValue == null
          ? await collection.findOne<CounterDoc>(
              { occurredAt: { $lte: from } },
              { sort: { occurredAt: -1 } },
            )
          : null
      if (stats) {
        stats.documentsRead += resets.length + [first, last, baseline].filter(Boolean).length
      }
      return computeWindow(from, to, first, last, resets, baseline)
    }),
  )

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
