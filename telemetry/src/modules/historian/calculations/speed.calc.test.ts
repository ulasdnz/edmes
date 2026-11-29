import { profileOperations, setupMongoDatabase } from '@mes/testing'
import mongoose, { Types } from 'mongoose'
import { describe, expect, it } from 'vitest'
import {
  getHistorianCollection,
  type HistorianSample,
  initializeHistorianCollection,
  insertSample,
} from '../../ingestion/historian.repository.js'
import type { PredecessorEntry } from '../../ingestion/predecessor-cache.js'
import { buildSample, nextPredecessor } from '../../ingestion/sample-builder.js'
import { calculateSpeedAvgMulti as calculateOracle } from './__oracle__/speed.oracle.js'
import { calculateSpeedAvg, calculateSpeedAvgMulti, type SpeedMultiResult } from './speed.calc.js'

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

// Builds every sample the way ingestion does, so cumArea and seq are real. A value equal to the
// one stored before it is dropped, as ingestion drops it as same_value.
const buildStream = (points: { at: number; value: number }[]): HistorianSample[] => {
  const samples: HistorianSample[] = []
  let pred: PredecessorEntry | undefined
  for (const p of points) {
    if (pred && p.value === pred.value) continue
    const occurredAt = new Date(p.at)
    samples.push(buildSample('speed', p.value, occurredAt, pred))
    pred = nextPredecessor('speed', p.value, occurredAt, pred)
  }
  return samples
}

let tagCounter = 0
const seedTag = async (samples: HistorianSample[]): Promise<string> => {
  const tagId = `speed_${Date.now()}_${tagCounter++}`
  await initializeHistorianCollection(tagId)
  const collection = getHistorianCollection(tagId)
  for (let i = 0; i < samples.length; i += 10_000) {
    await collection.insertMany(samples.slice(i, i + 10_000).map(s => ({ ...s })))
  }
  return tagId
}

// A speed that changes every few seconds, sometimes stays the same, with gaps of hours between
const randomStream = (rand: () => number, count: number) => {
  const points: { at: number; value: number }[] = []
  let at = T0
  for (let i = 0; i < count; i++) {
    at +=
      rand() < 0.02
        ? (1 + Math.floor(rand() * 6)) * 3_600_000
        : (1 + Math.floor(rand() * 60)) * SECOND
    points.push({ at, value: rand() < 0.1 ? 0 : Math.floor(rand() * 500) / 4 })
    if (rand() < 0.15) points.push({ at: at + 1, value: points[points.length - 1].value })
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

// valueArea within 1e-6 relative, everything else the oracle's own number
const expectEquivalent = (actual: SpeedMultiResult, expected: SpeedMultiResult, label: string) => {
  expect(actual.windows.length, label).toBe(expected.windows.length)
  const close = (a: number, e: number, what: string) =>
    expect(Math.abs(a - e), `${label} ${what}: ${a} vs ${e}`).toBeLessThanOrEqual(
      1e-6 * Math.max(Math.abs(e), 1),
    )
  actual.windows.forEach((w, i) => {
    const e = expected.windows[i]
    const where = `${label} window ${i}`
    expect(w.from, where).toEqual(e.from)
    expect(w.to, where).toEqual(e.to)
    expect(w.durationMs, where).toBe(e.durationMs)
    expect(w.sampleCount, where).toBe(e.sampleCount)
    close(w.valueArea, e.valueArea, 'valueArea')
    close(w.timeWeightedAverage, e.timeWeightedAverage, 'timeWeightedAverage')
  })
  expect(actual.total.durationMs, label).toBe(expected.total.durationMs)
  close(actual.total.valueArea, expected.total.valueArea, 'total valueArea')
  close(actual.total.timeWeightedAverage, expected.total.timeWeightedAverage, 'total average')
}

describe('calculateSpeedAvgMulti against the read-every-sample oracle', () => {
  it('equals the oracle for 20 seeded random streams of 2,000 samples with 30 windows each', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rand = seeded(seed)
      const points = randomStream(rand, 2000)
      const tagId = await seedTag(buildStream(points))
      // The first stream asks only for windows opening before its first sample, so no window
      // has a sample to start from
      const windows =
        seed === 1
          ? randomWindows(rand, points, 30).map(w => ({
              from: new Date(Math.min(w.from.getTime(), points[0].at - 1)),
              to: w.to,
            }))
          : randomWindows(rand, points, 30)

      const expected = await calculateOracle(tagId, windows)
      const actual = await calculateSpeedAvgMulti(tagId, windows)

      expectEquivalent(actual, expected, `seed ${seed}`)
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

    expectEquivalent(
      await calculateSpeedAvgMulti(tagId, windows),
      await calculateOracle(tagId, windows),
      'overlap',
    )
  })

  it('returns no windows and a zero total for no windows', async () => {
    expect(await calculateSpeedAvgMulti('speed_none', [])).toEqual({
      windows: [],
      total: { durationMs: 0, timeWeightedAverage: 0, valueArea: 0 },
    })
  })

  it('keeps the result shape: window fields plus a total, and the legacy single-window wrapper', async () => {
    const tagId = await seedTag(
      buildStream([
        { at: T0, value: 10 },
        { at: T0 + 5 * SECOND, value: 20 },
      ]),
    )
    const window = { from: new Date(T0), to: new Date(T0 + 10 * SECOND) }

    const result = await calculateSpeedAvgMulti(tagId, [window])
    expect(result).toEqual({
      windows: [
        {
          ...window,
          durationMs: 10_000,
          valueArea: 10 * 5000 + 20 * 5000,
          timeWeightedAverage: 15,
          sampleCount: 2,
        },
      ],
      total: { durationMs: 10_000, timeWeightedAverage: 15, valueArea: 150_000 },
    })
    expect(await calculateSpeedAvg(tagId, window.from, window.to)).toEqual({
      totalArea: 150,
      weightedAvg: 15,
      durationSec: 10,
    })
  })
})

describe('calculateSpeedAvgMulti against known values', () => {
  const at = (s: number) => T0 + s * SECOND
  const window = (from: number, to: number) => ({ from: new Date(at(from)), to: new Date(at(to)) })

  // 10 from second 0, 20 from second 100, 5 from second 300
  const seedKnown = () =>
    seedTag(
      buildStream([
        { at: at(0), value: 10 },
        { at: at(100), value: 20 },
        { at: at(300), value: 5 },
      ]),
    )

  it('holds the last value across a window inside a gap, with no sample in it', async () => {
    const tagId = await seedKnown()
    const result = await calculateSpeedAvgMulti(tagId, [window(120, 220)])
    expect(result.windows[0]).toMatchObject({
      durationMs: 100_000,
      valueArea: 20 * 100_000,
      timeWeightedAverage: 20,
      sampleCount: 0,
    })
    expectEquivalent(result, await calculateOracle(tagId, [window(120, 220)]), 'gap')
  })

  it('counts nothing before the first sample', async () => {
    const tagId = await seedKnown()
    const before = window(-500, -100)
    const across = window(-50, 50)

    const resultBefore = await calculateSpeedAvgMulti(tagId, [before])
    expect(resultBefore.windows[0]).toMatchObject({
      // The oracle reports no duration where no sample exists yet
      durationMs: 0,
      valueArea: 0,
      timeWeightedAverage: 0,
      sampleCount: 0,
    })
    const resultAcross = await calculateSpeedAvgMulti(tagId, [across])
    // the first 50 s have no value yet, the next 50 s run at 10
    expect(resultAcross.windows[0].valueArea).toBe(10 * 50_000)
    expect(resultAcross.windows[0].sampleCount).toBe(1)
    expectEquivalent(resultBefore, await calculateOracle(tagId, [before]), 'before')
    expectEquivalent(resultAcross, await calculateOracle(tagId, [across]), 'across')
  })

  it('starts exactly on a sample: that sample is the opening value and is counted', async () => {
    const tagId = await seedKnown()
    const w = window(100, 200)
    const result = await calculateSpeedAvgMulti(tagId, [w])
    expect(result.windows[0]).toMatchObject({
      valueArea: 20 * 100_000,
      timeWeightedAverage: 20,
      sampleCount: 1,
    })
    expectEquivalent(result, await calculateOracle(tagId, [w]), 'start on sample')
  })

  it('ends exactly on a sample: that sample is counted and adds no area', async () => {
    const tagId = await seedKnown()
    const w = window(50, 300)
    const result = await calculateSpeedAvgMulti(tagId, [w])
    expect(result.windows[0]).toMatchObject({
      valueArea: 10 * 50_000 + 20 * 200_000,
      sampleCount: 2,
    })
    expectEquivalent(result, await calculateOracle(tagId, [w]), 'end on sample')
  })

  it('spans the first sample to the last and beyond it', async () => {
    const tagId = await seedKnown()
    const w = window(0, 400)
    const result = await calculateSpeedAvgMulti(tagId, [w])
    expect(result.windows[0]).toMatchObject({
      valueArea: 10 * 100_000 + 20 * 200_000 + 5 * 100_000,
      sampleCount: 3,
    })
    expectEquivalent(result, await calculateOracle(tagId, [w]), 'whole')
  })

  it('holds the value across the samples a same_value drop left out', async () => {
    // 10 at 0 s, 10 again at 50 s (dropped), 30 at 100 s
    const tagId = await seedTag(
      buildStream([
        { at: at(0), value: 10 },
        { at: at(50), value: 10 },
        { at: at(100), value: 30 },
      ]),
    )
    const w = window(25, 150)
    const result = await calculateSpeedAvgMulti(tagId, [w])
    expect(result.windows[0]).toMatchObject({
      valueArea: 10 * 75_000 + 30 * 50_000,
      sampleCount: 1,
    })
    expectEquivalent(result, await calculateOracle(tagId, [w]), 'same_value')
  })

  it('answers zeros for a tag with no samples', async () => {
    const tagId = await seedTag([])
    const result = await calculateSpeedAvgMulti(tagId, [window(0, 100)])
    expect(result.windows[0]).toMatchObject({
      durationMs: 0,
      valueArea: 0,
      timeWeightedAverage: 0,
      sampleCount: 0,
    })
  })
})

// 100,000 samples a second apart: what a window costs must not grow with them
const costStream = () =>
  Array.from({ length: 100_000 }, (_, i) => ({ at: T0 + i * SECOND, value: 300 + (i % 50) }))

// The aggregate that reads a tag's windows is profiled under the database, not under the collection
const AGGREGATE = '$cmd.aggregate'

const docsExamined = (operations: mongoose.mongo.Document[]) =>
  operations.reduce((sum, op) => sum + (op.docsExamined ?? 0), 0)

describe('calculateSpeedAvgMulti cost', () => {
  it('reads at most 4 documents for a window of a minute, a day and the whole range of 100,000 samples', async () => {
    const points = costStream()
    const tagId = await seedTag(buildStream(points))
    const windows = {
      minute: { from: new Date(points[60_000].at), to: new Date(points[60_060].at) },
      day: { from: new Date(points[5_000].at), to: new Date(points[91_400].at) },
      whole: { from: new Date(T0 - SECOND), to: new Date(points[99_999].at) },
    }

    for (const [name_, w] of Object.entries(windows)) {
      const run = await profileOperations(AGGREGATE, () => calculateSpeedAvgMulti(tagId, [w]))
      expect(run.operations, name_).toHaveLength(1)
      expect(docsExamined(run.operations), name_).toBeLessThanOrEqual(4)
      expectEquivalent(run.result, await calculateOracle(tagId, [w]), name_)
    }
  })

  it('reads at most 4 documents per window when several windows are asked at once', async () => {
    const points = costStream()
    const tagId = await seedTag(buildStream(points))
    const windows = Array.from({ length: 10 }, (_, i) => ({
      from: new Date(points[i * 9_000].at + 500),
      to: new Date(points[i * 9_000 + 8_000].at + 500),
    }))

    const run = await profileOperations(AGGREGATE, () => calculateSpeedAvgMulti(tagId, windows))
    // One command for all the windows, each edge one index seek
    expect(run.operations).toHaveLength(1)
    expect(docsExamined(run.operations)).toBeLessThanOrEqual(4 * windows.length)
  })
})

describe('calculateSpeedAvgMulti while a tag gets its first sample', () => {
  // A tag's first sample creates its collection. MongoDB fails an aggregate that read a
  // collection as missing and finds it at a later yield, so the reads yield at every document
  // here to widen that moment.
  it('answers while the first sample creates the collection', async () => {
    const admin = (mongoose.connection.db as mongoose.mongo.Db).admin()
    await admin.command({ setParameter: 1, internalQueryExecYieldIterations: 1 })
    try {
      for (let round = 0; round < 20; round++) {
        const tagId = new Types.ObjectId().toHexString()
        const windows = Array.from({ length: 5000 }, (_, i) => ({
          from: new Date(T0 + i * SECOND),
          to: new Date(T0 + (i + 1) * SECOND),
        }))
        const [result] = await Promise.all([
          calculateSpeedAvgMulti(tagId, windows),
          insertSample(tagId, buildSample('speed', 300, new Date(T0 + SECOND / 2), undefined)),
        ])
        expect(result.windows).toHaveLength(windows.length)
      }
    } finally {
      // MongoDB's default. The other calculation's test sets the same parameter, maybe at once, so
      // a value read before could be this test's own
      await admin.command({ setParameter: 1, internalQueryExecYieldIterations: 1000 })
    }
  })
})
