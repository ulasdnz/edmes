import { MONGO_ENVIRONMENT, MONGO_IMAGE, profileOperations } from '@mes/testing'
import mongoose from 'mongoose'
import { GenericContainer, Wait } from 'testcontainers'
import { calculateProducedMulti } from '../src/modules/historian/calculations/counter.calc.js'
import { calculateSpeedAvgMulti } from '../src/modules/historian/calculations/speed.calc.js'
import {
  getHistorianCollection,
  type HistorianSample,
  insertSample,
} from '../src/modules/ingestion/historian.repository.js'
import type { PredecessorEntry } from '../src/modules/ingestion/predecessor-cache.js'
import { buildSample, nextPredecessor } from '../src/modules/ingestion/sample-builder.js'

// Measures what one window summary costs on a tag with 1,000,000 samples, one a second, so the
// numbers before and after the seek-based calculation come from the same data. Prints JSON, and
// exits with 1 when a window reads more documents than the spec allows.

const SAMPLES = 1_000_000
const RESET_EVERY = 100_000
const BATCH = 10_000
const START = new Date('2026-01-01T00:00:00.000Z')
const HOUR = 3_600_000
const WINDOWS = [
  { name: '1h', ms: HOUR },
  { name: '8h', ms: 8 * HOUR },
  { name: '7d', ms: 7 * 24 * HOUR },
]

const counterValue = (i: number) => i % RESET_EVERY
// Changes every second, as ingestion drops a sample whose value did not change
const speedValue = (i: number) => 300 + (i % 50)

// Builds each sample as ingestion does, then writes them in batches
async function seed(tagId: string, behavior: 'counter' | 'speed', valueAt: (i: number) => number) {
  let pred: PredecessorEntry | undefined
  let batch: HistorianSample[] = []
  const collection = getHistorianCollection(tagId)
  for (let i = 0; i < SAMPLES; i++) {
    const occurredAt = new Date(START.getTime() + i * 1000)
    const value = valueAt(i)
    const sample = buildSample(behavior, value, occurredAt, pred)
    pred = nextPredecessor(behavior, value, occurredAt, pred)
    // The first sample goes through the repository, which creates the collection's index
    if (i === 0) await insertSample(tagId, sample)
    else batch.push(sample)
    if (batch.length === BATCH) {
      await collection.insertMany(batch)
      batch = []
    }
  }
  if (batch.length > 0) await collection.insertMany(batch)
}

type Operation = { op?: string; docsExamined?: number; planSummary?: string }

async function measure(
  tagId: string,
  calculate: (tagId: string, windows: Array<{ from: Date; to: Date }>) => Promise<unknown>,
  windowMs: number,
  end: Date,
) {
  const windows = [{ from: new Date(end.getTime() - windowMs), to: end }]
  const started = performance.now()
  // The reads go to the tag's collection, or into one aggregate on the database
  const { operations } = await profileOperations(
    [getHistorianCollection(tagId).collectionName, '$cmd.aggregate'],
    () => calculate(tagId, windows),
  )
  const durationMs = Math.round(performance.now() - started)
  const read = operations as Operation[]
  // No profiled read would read as no document read
  if (read.length === 0) throw new Error(`the profiler saw no read of tag ${tagId}`)
  return {
    durationMs,
    docsExamined: read.reduce((sum, operation) => sum + (operation.docsExamined ?? 0), 0),
    operations: read.map(operation => ({
      op: operation.op,
      docsExamined: operation.docsExamined ?? 0,
      planSummary: operation.planSummary,
    })),
  }
}

async function main() {
  const container = await new GenericContainer(MONGO_IMAGE)
    .withEnvironment(MONGO_ENVIRONMENT)
    .withExposedPorts(27017)
    .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
    .start()
  try {
    await mongoose.connect(
      `mongodb://127.0.0.1:${container.getMappedPort(27017)}/measure?directConnection=true`,
    )

    const counterTagId = 'a'.repeat(24)
    const speedTagId = 'b'.repeat(24)
    await seed(counterTagId, 'counter', counterValue)
    await seed(speedTagId, 'speed', speedValue)
    const end = new Date(START.getTime() + (SAMPLES - 1) * 1000)

    // The spec's bound: at most 4 documents read per window, plus one per counter reset inside it,
    // whatever the window's length. A window (from, to] ends at the last sample.
    const results: Record<string, unknown> = {}
    const overLimit: string[] = []
    for (const { name, ms } of WINDOWS) {
      const firstIndex = SAMPLES - 1 - ms / 1000
      const resets = Math.floor((SAMPLES - 1) / RESET_EVERY) - Math.floor(firstIndex / RESET_EVERY)
      const produced = {
        ...(await measure(counterTagId, calculateProducedMulti, ms, end)),
        limit: 4 + resets,
      }
      const speedAvg = { ...(await measure(speedTagId, calculateSpeedAvgMulti, ms, end)), limit: 4 }
      for (const [calculation, result] of Object.entries({ produced, speedAvg })) {
        if (result.docsExamined > result.limit) {
          overLimit.push(
            `${name} ${calculation}: ${result.docsExamined} documents, at most ${result.limit}`,
          )
        }
      }
      results[name] = { produced, speedAvg }
    }
    process.stdout.write(
      `${JSON.stringify({ samplesPerTag: SAMPLES, resetEvery: RESET_EVERY, end, windows: results }, null, 2)}\n`,
    )
    if (overLimit.length > 0) {
      process.stderr.write(`Documents read over the limit:\n${overLimit.join('\n')}\n`)
      process.exitCode = 1
    }
  } finally {
    await mongoose.disconnect()
    await container.stop()
  }
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`)
  process.exitCode = 1
})
