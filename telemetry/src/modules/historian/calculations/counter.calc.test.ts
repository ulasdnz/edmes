import { profileOperations, setupMongoDatabase } from '@mes/testing'
import type mongoose from 'mongoose'
import { describe, expect, it } from 'vitest'
import {
  getHistorianCollection,
  type HistorianSample,
  initializeHistorianCollection,
} from '../../ingestion/historian.repository.js'
import type { PredecessorEntry } from '../../ingestion/predecessor-cache.js'
import { buildSample, nextPredecessor } from '../../ingestion/sample-builder.js'
import { calculateProducedMulti } from './__oracle__/counter.oracle.js'
import {
  calculateProduced,
  calculateProducedMulti as calculateSeek,
  placeWindowReads,
  type WindowReads,
} from './counter.calc.js'

setupMongoDatabase()

const T0 = Date.UTC(2026, 3, 1)
const SECOND = 1000

// Deterministic generator, so a failing stream can be rebuilt from its seed
const seeded = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Builds every sample the way ingestion does, so prevValue, prevTs, prev2* and reset are real
const buildStream = (points: { at: number; value: number }[]): HistorianSample[] => {
  const samples: HistorianSample[] = []
  let pred: PredecessorEntry | undefined
  for (const p of points) {
    const occurredAt = new Date(p.at)
    samples.push(buildSample('counter', p.value, occurredAt, pred))
    pred = nextPredecessor('counter', p.value, occurredAt, pred)
  }
  return samples
}

let tagCounter = 0
const seedTag = async (samples: HistorianSample[], withIndex = true): Promise<string> => {
  const tagId = `counter_${Date.now()}_${tagCounter++}`
  if (withIndex) await initializeHistorianCollection(tagId)
  const collection = getHistorianCollection(tagId)
  for (let i = 0; i < samples.length; i += 10_000) {
    await collection.insertMany(samples.slice(i, i + 10_000).map(s => ({ ...s })))
  }
  return tagId
}

// A counter that climbs by random steps, with gaps of hours and the odd reset back to a low value
const randomStream = (rand: () => number, count: number) => {
  const points: { at: number; value: number }[] = []
  let at = T0
  let value = 100
  for (let i = 0; i < count; i++) {
    at +=
      rand() < 0.02
        ? (1 + Math.floor(rand() * 6)) * 3_600_000
        : (1 + Math.floor(rand() * 60)) * SECOND
    if (rand() < 0.01) value = Math.floor(rand() * 50)
    else value += 1 + Math.floor(rand() * 20)
    points.push({ at, value })
  }
  return points
}

const randomWindows = (rand: () => number, points: { at: number }[], count: number) => {
  const start = points[0].at
  const end = points[points.length - 1].at
  const span = end - start
  return Array.from({ length: count }, () => {
    const pick = () => {
      const kind = rand()
      // a third of the edges fall exactly on a sample, some before the first or after the last
      if (kind < 0.33) return points[Math.floor(rand() * points.length)].at
      if (kind < 0.4) return start - Math.floor(rand() * 3_600_000)
      if (kind < 0.47) return end + Math.floor(rand() * 3_600_000)
      return start + Math.floor(rand() * span)
    }
    const a = pick()
    const b = pick()
    return { from: new Date(Math.min(a, b)), to: new Date(Math.max(a, b)) }
  })
}

describe('calculateProducedMulti against the read-every-sample oracle', () => {
  it('equals the oracle for 20 seeded random streams of 2,000 samples with 30 windows each', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rand = seeded(seed)
      const points = randomStream(rand, 2000)
      const tagId = await seedTag(buildStream(points))
      // The first stream asks only for windows opening before its first sample, so no window
      // has a baseline to find
      const windows =
        seed === 1
          ? randomWindows(rand, points, 30).map(w => ({
              from: new Date(Math.min(w.from.getTime(), points[0].at - 1)),
              to: w.to,
            }))
          : randomWindows(rand, points, 30)

      const expected = await calculateProducedMulti(tagId, windows)
      const actual = await calculateSeek(tagId, windows)

      expect(actual.windows.length).toBe(30)
      actual.windows.forEach((w, i) => {
        expect(w.value, `seed ${seed} window ${i}`).toBe(expected.windows[i].value)
        expect(w.qualityFlags, `seed ${seed} window ${i}`).toEqual(expected.windows[i].qualityFlags)
        expect(w.from).toEqual(windows[i].from)
        expect(w.to).toEqual(windows[i].to)
      })
      expect(actual.total).toBe(expected.total)
    }
  })

  it('computes overlapping windows each on their own, as the oracle does', async () => {
    const points = randomStream(seeded(99), 500)
    const tagId = await seedTag(buildStream(points))
    const mid = points[250].at
    const windows = [
      { from: new Date(points[10].at), to: new Date(mid) },
      { from: new Date(points[100].at), to: new Date(points[400].at) },
      { from: new Date(mid - 600_000), to: new Date(mid + 600_000) },
      { from: new Date(points[10].at), to: new Date(mid) },
    ]

    const expected = await calculateProducedMulti(tagId, windows)
    const actual = await calculateSeek(tagId, windows)
    expect(actual).toEqual(expected)
  })

  it('still answers on a collection created without the partial index, as the oracle does', async () => {
    const rand = seeded(7)
    const points = randomStream(rand, 1000)
    const tagId = await seedTag(buildStream(points), false)
    const windows = randomWindows(rand, points, 15)

    const expected = await calculateProducedMulti(tagId, windows)
    const actual = await calculateSeek(tagId, windows)
    expect(actual).toEqual(expected)
  })

  it('returns no windows and a zero total for no windows', async () => {
    expect(await calculateSeek('counter_none', [])).toEqual({ windows: [], total: 0 })
  })

  it('keeps the result shape: from, to, value and qualityFlags per window plus the total', async () => {
    const tagId = await seedTag(
      buildStream([
        { at: T0, value: 10 },
        { at: T0 + 10 * SECOND, value: 30 },
      ]),
    )
    const window = { from: new Date(T0), to: new Date(T0 + 20 * SECOND) }
    const result = await calculateSeek(tagId, [window])
    expect(result).toEqual({
      windows: [{ ...window, value: 20, qualityFlags: [] }],
      total: 20,
    })
    expect(await calculateProduced(tagId, window.from, window.to)).toBe(20)
  })
})

describe('calculateProducedMulti edge cases against known values', () => {
  const at = (s: number) => T0 + s * SECOND

  it('adds the peak before a reset and flags it', async () => {
    // 10, 40, 90, then the counter restarts: 5, 30
    const tagId = await seedTag(
      buildStream([
        { at: at(0), value: 10 },
        { at: at(10), value: 40 },
        { at: at(20), value: 90 },
        { at: at(30), value: 5 },
        { at: at(40), value: 30 },
      ]),
    )
    const window = { from: new Date(at(5)), to: new Date(at(100)) }
    const result = await calculateSeek(tagId, [window])
    const expected = await calculateProducedMulti(tagId, [window])
    expect(result.windows[0].qualityFlags).toContain('counter_reset_observed')
    expect(result).toEqual(expected)
  })

  it('treats the window as (from, to]: a sample on from is the baseline, one on to is inside', async () => {
    const tagId = await seedTag(
      buildStream([
        { at: at(0), value: 100 },
        { at: at(10), value: 150 },
        { at: at(20), value: 200 },
      ]),
    )
    const result = await calculateSeek(tagId, [
      { from: new Date(at(0)), to: new Date(at(10)) },
      { from: new Date(at(10)), to: new Date(at(20)) },
    ])
    expect(result.windows.map(w => w.value)).toEqual([50, 50])
    expect(result.windows.map(w => w.qualityFlags)).toEqual([[], []])
    expect(result.total).toBe(100)
  })

  it('[Ruling 58] flags missing_baseline when nothing precedes the window and opens from its first sample: that sample alone counts 0', async () => {
    const tagId = await seedTag(buildStream([{ at: at(10), value: 100 }]))
    const window = { from: new Date(at(0)), to: new Date(at(20)) }
    const result = await calculateSeek(tagId, [window])
    expect(result.windows[0].value).toBe(0)
    expect(result.windows[0].qualityFlags).toEqual(['missing_baseline'])
    expect(result).toEqual(await calculateProducedMulti(tagId, [window]))
  })

  it("[Ruling 58] a new tag's first report 125,000 rising to 125,600 in the same window → counts only the 600 of the rise, flagged missing_baseline", async () => {
    const tagId = await seedTag(
      buildStream([
        { at: at(10), value: 125_000 },
        { at: at(20), value: 125_250 },
        { at: at(30), value: 125_600 },
      ]),
    )
    const window = { from: new Date(at(0)), to: new Date(at(40)) }
    const result = await calculateSeek(tagId, [window])
    expect(result.windows[0].value).toBe(600)
    expect(result.windows[0].qualityFlags).toEqual(['missing_baseline'])
    expect(result).toEqual(await calculateProducedMulti(tagId, [window]))
  })

  it('[Ruling 58] the reset stream split at its post-drop sample → the peak is added once, and the two windows never sum above the union window (110)', async () => {
    // 10, 40, 90, then the counter restarts: 5 (the post-drop sample, at 30), 30
    const tagId = await seedTag(
      buildStream([
        { at: at(0), value: 10 },
        { at: at(10), value: 40 },
        { at: at(20), value: 90 },
        { at: at(30), value: 5 },
        { at: at(40), value: 30 },
      ]),
    )
    const union = { from: new Date(at(5)), to: new Date(at(100)) }
    const split = [
      { from: new Date(at(5)), to: new Date(at(30)) },
      { from: new Date(at(30)), to: new Date(at(100)) },
    ]

    const whole = await calculateSeek(tagId, [union])
    const parts = await calculateSeek(tagId, split)

    expect(whole.total).toBe(110)
    // 10 → 90 is 80 in the first; the second opens at the post-drop 5 and rises to 30 with no peak
    expect(parts.windows.map(w => w.value)).toEqual([80, 25])
    expect(parts.windows[1].qualityFlags).toEqual([])
    expect(parts.total).toBeLessThanOrEqual(whole.total)
    expect(parts).toEqual(await calculateProducedMulti(tagId, split))
  })

  it('flags samples_missing for an empty window and for a window inside a gap', async () => {
    const tagId = await seedTag(
      buildStream([
        { at: at(0), value: 100 },
        { at: at(1000), value: 200 },
      ]),
    )
    const result = await calculateSeek(tagId, [
      { from: new Date(at(100)), to: new Date(at(900)) },
      { from: new Date(at(2000)), to: new Date(at(3000)) },
      { from: new Date(at(50)), to: new Date(at(50)) },
    ])
    for (const w of result.windows) {
      expect(w.value).toBe(0)
      expect(w.qualityFlags).toEqual(['samples_missing'])
    }
  })
})

// 100,000 samples a second apart with three resets: what a window costs must not grow with them
const costStream = () => {
  const points: { at: number; value: number }[] = []
  let value = 0
  for (let i = 0; i < 100_000; i++) {
    if (i === 25_000 || i === 50_000 || i === 75_000) value = 0
    value += 1
    points.push({ at: T0 + i * SECOND, value })
  }
  return points
}

// The aggregate that reads a tag's windows is profiled under the database, not under the collection
const AGGREGATE = '$cmd.aggregate'

const docsExamined = (operations: mongoose.mongo.Document[]) =>
  operations.reduce((sum, op) => sum + (op.docsExamined ?? 0), 0)
const keysExamined = (operations: mongoose.mongo.Document[]) =>
  operations.reduce((sum, op) => sum + (op.keysExamined ?? 0), 0)

describe('calculateProducedMulti cost', () => {
  it('reads at most 4 documents for a minute and at most 7 for the whole range of 100,000 samples', async () => {
    const points = costStream()
    const tagId = await seedTag(buildStream(points))
    const minute = { from: new Date(points[60_000].at), to: new Date(points[60_060].at) }
    const whole = { from: new Date(T0 - SECOND), to: new Date(points[99_999].at) }

    const minuteRun = await profileOperations(AGGREGATE, () => calculateSeek(tagId, [minute]))
    const wholeRun = await profileOperations(AGGREGATE, () => calculateSeek(tagId, [whole]))

    expect(docsExamined(minuteRun.operations)).toBeLessThanOrEqual(4)
    expect(docsExamined(wholeRun.operations)).toBeLessThanOrEqual(7)
    expect(minuteRun.result.windows[0].value).toBe(60)
    expect(wholeRun.result).toEqual(await calculateProducedMulti(tagId, [whole]))
  })

  it('sends the windows of a tag as one command that reads at most 4 documents a window plus its resets', async () => {
    const points = costStream()
    const tagId = await seedTag(buildStream(points))
    const windows = Array.from({ length: 30 }, (_, i) => ({
      from: new Date(points[i * 3_000].at + 500),
      to: new Date(points[i * 3_000 + 2_900].at + 500),
    }))
    // The windows that hold one of the three resets, at samples 25,000, 50,000 and 75,000
    const resets = windows.filter(w =>
      [25_000, 50_000, 75_000].some(
        r => w.from.getTime() < points[r].at && points[r].at <= w.to.getTime(),
      ),
    ).length

    const { result, operations } = await profileOperations(AGGREGATE, () =>
      calculateSeek(tagId, windows),
    )

    expect(operations).toHaveLength(1)
    expect(docsExamined(operations)).toBeLessThanOrEqual(4 * windows.length + resets)
    expect(keysExamined(operations)).toBeLessThanOrEqual(4 * windows.length + resets)
    expect(result).toEqual(await calculateProducedMulti(tagId, windows))
  })

  it('seeks the reset samples through the partial index occurredAt_1_reset', async () => {
    const points = costStream()
    const tagId = await seedTag(buildStream(points))
    const whole = { from: new Date(T0 - SECOND), to: new Date(points[99_999].at) }

    // Without the partial index the reset read would walk the 100,000 samples of the range
    const { operations } = await profileOperations(AGGREGATE, () => calculateSeek(tagId, [whole]))
    expect(docsExamined(operations)).toBeLessThanOrEqual(7)
    expect(keysExamined(operations)).toBeLessThanOrEqual(7)

    // The same read with literal bounds, as the $lookup applies its let variables
    const explained = await getHistorianCollection(tagId)
      .find({ reset: true, occurredAt: { $gt: whole.from, $lte: whole.to } })
      .sort({ occurredAt: 1 })
      .explain('queryPlanner')
    const plan = JSON.stringify(explained.queryPlanner.winningPlan)
    expect(plan).toContain('IXSCAN')
    expect(plan).toContain('occurredAt_1_reset')
  })

  it('reads no baseline when the first sample of the window carries a prevValue, one when it does not', async () => {
    const points = costStream()
    const samples = buildStream(points)
    // The sample after points[500] has lost its predecessor, as after a gap the ingestion could
    // not bridge: its window needs the last sample at or before `from` as baseline
    samples[501] = { ...samples[501], prevValue: null, prevTs: null }
    const tagId = await seedTag(samples)
    const inside = { from: new Date(points[900].at), to: new Date(points[960].at) }
    const noPrev = { from: new Date(points[500].at), to: new Date(points[560].at) }
    const atStart = { from: new Date(T0 - 10 * SECOND), to: new Date(points[60].at) }

    const withPrev = await profileOperations(AGGREGATE, () => calculateSeek(tagId, [inside]))
    const withoutPrev = await profileOperations(AGGREGATE, () => calculateSeek(tagId, [noPrev]))
    const beforeAll = await profileOperations(AGGREGATE, () => calculateSeek(tagId, [atStart]))

    // one command each; first and last, plus the baseline only for the window that needs it
    for (const run of [withPrev, withoutPrev, beforeAll]) expect(run.operations).toHaveLength(1)
    expect(docsExamined(withPrev.operations)).toBe(2)
    expect(docsExamined(withoutPrev.operations)).toBe(3)
    // its first sample has no prevValue but no sample precedes it either: the read finds nothing
    expect(docsExamined(beforeAll.operations)).toBe(2)
    expect(withoutPrev.result).toEqual(await calculateProducedMulti(tagId, [noPrev]))
  })
})

describe('initializeHistorianCollection', () => {
  it('creates the partial index { occurredAt: 1 } named occurredAt_1_reset for reset samples', async () => {
    const tagId = `counter_index_${Date.now()}`
    await initializeHistorianCollection(tagId)
    const indexes = await getHistorianCollection(tagId).indexes()
    const index = indexes.find(i => i.name === 'occurredAt_1_reset')
    expect(index?.key).toEqual({ occurredAt: 1 })
    expect(index?.partialFilterExpression).toEqual({ reset: true })
  })
})

describe('placeWindowReads', () => {
  // Window i holds one sample that adds (i + 1) x 10 to the counter
  const windows = [0, 1, 2].map(i => ({
    from: new Date(T0 + i * 60 * SECOND),
    to: new Date(T0 + (i + 1) * 60 * SECOND),
  }))
  const readOf = (i: number): WindowReads => {
    const doc = {
      _id: `sample_${i}`,
      occurredAt: new Date(T0 + (i * 60 + 30) * SECOND),
      value: 100 * i + (i + 1) * 10,
      prevValue: 100 * i,
      prevTs: new Date(T0 + i * 60 * SECOND),
      prev2Value: null,
      reset: false,
    }
    return { i, first: [doc], last: [doc], resets: [], baseline: [] }
  }

  it('gives each window its own reads whatever order the aggregate returns them in', () => {
    const results = placeWindowReads(windows, [readOf(2), readOf(0), readOf(1)])

    expect(results.map(r => r.value)).toEqual([10, 20, 30])
    results.forEach((r, i) => {
      expect(r.from).toEqual(windows[i].from)
      expect(r.to).toEqual(windows[i].to)
    })
  })

  it('leaves the other windows in place when one window has no reads', () => {
    const results = placeWindowReads(windows, [readOf(2), readOf(0)])

    expect(results).toHaveLength(3)
    expect(results.map(r => r.value)).toEqual([10, 0, 30])
    expect(results[1].qualityFlags).toEqual(['samples_missing'])
    expect(results.map(r => r.from)).toEqual(windows.map(w => w.from))
  })
})
