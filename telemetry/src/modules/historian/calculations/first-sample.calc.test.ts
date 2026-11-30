import { MONGO_ENVIRONMENT, MONGO_IMAGE } from '@mes/testing'
import mongoose, { Types } from 'mongoose'
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  getHistorianCollection,
  type HistorianSample,
  insertSample,
} from '../../ingestion/historian.repository.js'
import { buildSample } from '../../ingestion/sample-builder.js'
import { calculateProducedMulti } from './counter.calc.js'
import { calculateSpeedAvgMulti } from './speed.calc.js'

// A tag's first sample creates its collection. An aggregate's `$lookup` acquires the tag's
// collection when it builds the read for a window and restores that acquisition when it loads the
// read's first batch; MongoDB kills the aggregate when a collection it acquired as missing is there
// at the restore. These tests hold the read between the two with MongoDB's
// `hangBeforeDocumentSourceCursorLoadBatch` failpoint, create the collection there and let the read
// go on. Failpoints need test commands, so the tests run on a MongoDB of their own, a standalone
// server as under compose.
let mongo: StartedTestContainer
let admin: mongoose.mongo.Admin

beforeAll(async () => {
  mongo = await new GenericContainer(MONGO_IMAGE)
    .withEnvironment(MONGO_ENVIRONMENT)
    .withCommand(['mongod', '--setParameter', 'enableTestCommands=1'])
    .withExposedPorts(27017)
    .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
    .start()
  await mongoose.connect(
    `mongodb://127.0.0.1:${mongo.getMappedPort(27017)}/first_sample?directConnection=true`,
  )
  admin = (mongoose.connection.db as mongoose.mongo.Db).admin()
})

afterAll(async () => {
  await mongoose.disconnect()
  await mongo?.stop()
})

const FAIL_POINT = 'hangBeforeDocumentSourceCursorLoadBatch'

// Runs `read` on a tag without a collection, holds it before its first batch from the tag's
// collection, stores the tag's first sample there and lets the read go on
const readWhileFirstSampleArrives = async <T>(
  tagId: string,
  read: () => Promise<T>,
  sample: HistorianSample,
): Promise<T> => {
  const { count } = await admin.command({
    configureFailPoint: FAIL_POINT,
    mode: 'alwaysOn',
    data: { nss: getHistorianCollection(tagId).namespace },
  })
  const [result] = await Promise.all([
    read(),
    (async () => {
      try {
        // Ends no later than the test does (testTimeout in vitest.config.ts)
        await admin.command({
          waitForFailPoint: FAIL_POINT,
          timesEntered: count + 1,
          maxTimeMS: 30_000,
        })
        await insertSample(tagId, sample)
      } finally {
        await admin.command({ configureFailPoint: FAIL_POINT, mode: 'off' })
      }
    })(),
  ])
  return result
}

const T0 = Date.UTC(2026, 3, 1)
const SECOND = 1000

// The most windows a historian request asks for (targetPoints in historian.validators.ts)
const windows = Array.from({ length: 5000 }, (_, i) => ({
  from: new Date(T0 + i * SECOND),
  to: new Date(T0 + (i + 1) * SECOND),
}))

describe('calculateProducedMulti while a tag gets its first sample', () => {
  it('answers when the first sample creates the collection during the read', async () => {
    const tagId = new Types.ObjectId().toHexString()
    const result = await readWhileFirstSampleArrives(
      tagId,
      () => calculateProducedMulti(tagId, windows),
      buildSample('counter', 1, new Date(T0 + SECOND / 2), undefined),
    )
    expect(result.windows).toHaveLength(windows.length)
  })
})

describe('calculateSpeedAvgMulti while a tag gets its first sample', () => {
  it('answers when the first sample creates the collection during the read', async () => {
    const tagId = new Types.ObjectId().toHexString()
    const result = await readWhileFirstSampleArrives(
      tagId,
      () => calculateSpeedAvgMulti(tagId, windows),
      buildSample('speed', 300, new Date(T0 + SECOND / 2), undefined),
    )
    expect(result.windows).toHaveLength(windows.length)
  })
})
