import { profileOperations, setupMongoDatabase } from '@mes/testing'
import type mongoose from 'mongoose'
import { Types } from 'mongoose'
import { describe, expect, it } from 'vitest'
import {
  getHistorianCollection,
  initializeHistorianCollection,
} from '../ingestion/historian.repository.js'
import Tag from '../tag/tag.model.js'
import { calculateStateDurations } from './calculations/binary.calc.js'
import { getLatest } from './historian.service.js'
import { getSummariesBatch } from './summaries-batch.service.js'

setupMongoDatabase()

const T0 = Date.UTC(2026, 3, 1)
const SECOND = 1000
const SAMPLES = 100_000

// 100,000 samples a second apart: what a read of the last or the previous sample costs must not
// grow with them
const seedTag = async (behavior: 'counter' | 'binary') => {
  const tag = await Tag.create({
    name: `${behavior} ${new Types.ObjectId()}`,
    tagTypeId: new Types.ObjectId(),
    behavior,
  })
  await initializeHistorianCollection(tag.id)
  await getHistorianCollection(tag.id).insertMany(
    Array.from({ length: SAMPLES }, (_, i) => ({
      occurredAt: new Date(T0 + i * SECOND),
      value: behavior === 'binary' ? i % 2 : i,
      prevValue: i === 0 ? null : behavior === 'binary' ? (i - 1) % 2 : i - 1,
      prevTs: i === 0 ? null : new Date(T0 + (i - 1) * SECOND),
      ...(behavior === 'counter' ? { prev2Value: null, prev2Ts: null, reset: false } : {}),
    })),
  )
  return tag
}

const docsExamined = (operations: mongoose.mongo.Document[]) =>
  operations.reduce((sum, op) => sum + (op.docsExamined ?? 0), 0)

describe('reading the last sample of a tag with 100,000 samples', () => {
  it('examines 1 document for latest in the batch and answers the last sample', async () => {
    const tag = await seedTag('counter')

    const { result, operations } = await profileOperations(`tag_samples_${tag.id}`, () =>
      getSummariesBatch([{ tagId: tag.id, latest: true }]),
    )

    expect(docsExamined(operations)).toBe(1)
    expect(result[tag.id]).toEqual({
      latest: {
        value: SAMPLES - 1,
        occurredAt: new Date(T0 + (SAMPLES - 1) * SECOND).toISOString(),
        unit: null,
      },
    })
  })

  it('examines 1 document for getLatest', async () => {
    const tag = await seedTag('counter')

    const { result, operations } = await profileOperations(`tag_samples_${tag.id}`, () =>
      getLatest(tag.id),
    )

    expect(docsExamined(operations)).toBe(1)
    expect(result?.value).toBe(SAMPLES - 1)
  })

  it('examines 1 document for the baseline before a binary window', async () => {
    const tag = await seedTag('binary')
    const from = new Date(T0 + 60_000 * SECOND)
    const to = new Date(from.getTime() + 10 * SECOND)

    const { result, operations } = await profileOperations(`tag_samples_${tag.id}`, () =>
      calculateStateDurations(tag.id, from, to),
    )

    // the baseline (1) and the ten samples inside the window
    expect(docsExamined(operations)).toBe(11)
    expect(result.segments[0].start).toEqual(from)
    expect(result.segments).toHaveLength(10)
  })
})
