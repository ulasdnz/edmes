import { MONGO_ENVIRONMENT, MONGO_IMAGE } from '@mes/testing'
import mongoose, { Types } from 'mongoose'
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { insertSample } from '../../ingestion/historian.repository.js'
import { buildSample } from '../../ingestion/sample-builder.js'
import { calculateProducedMulti } from './counter.calc.js'
import { calculateSpeedAvgMulti } from './speed.calc.js'

// A tag's first sample creates its collection. MongoDB fails an aggregate that read a collection as
// missing and finds it at a later yield, so the reads here yield at every document to widen that
// moment. internalQueryExecYieldIterations is a server-wide setting: on the MongoDB every test file
// of the run shares, every other file's queries would yield at every document too, so these tests
// run on a MongoDB of their own, a standalone server as under compose.
let mongo: StartedTestContainer

beforeAll(async () => {
  mongo = await new GenericContainer(MONGO_IMAGE)
    .withEnvironment(MONGO_ENVIRONMENT)
    .withExposedPorts(27017)
    .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
    .start()
  await mongoose.connect(
    `mongodb://127.0.0.1:${mongo.getMappedPort(27017)}/first_sample?directConnection=true`,
  )
  await (mongoose.connection.db as mongoose.mongo.Db)
    .admin()
    .command({ setParameter: 1, internalQueryExecYieldIterations: 1 })
})

afterAll(async () => {
  await mongoose.disconnect()
  await mongo?.stop()
})

const T0 = Date.UTC(2026, 3, 1)
const SECOND = 1000

const windows = Array.from({ length: 5000 }, (_, i) => ({
  from: new Date(T0 + i * SECOND),
  to: new Date(T0 + (i + 1) * SECOND),
}))

describe('calculateProducedMulti while a tag gets its first sample', () => {
  it('answers while the first sample creates the collection', async () => {
    for (let round = 0; round < 20; round++) {
      const tagId = new Types.ObjectId().toHexString()
      const [result] = await Promise.all([
        calculateProducedMulti(tagId, windows),
        insertSample(tagId, buildSample('counter', 1, new Date(T0 + SECOND / 2), undefined)),
      ])
      expect(result.windows).toHaveLength(windows.length)
    }
  })
})

describe('calculateSpeedAvgMulti while a tag gets its first sample', () => {
  it('answers while the first sample creates the collection', async () => {
    for (let round = 0; round < 20; round++) {
      const tagId = new Types.ObjectId().toHexString()
      const [result] = await Promise.all([
        calculateSpeedAvgMulti(tagId, windows),
        insertSample(tagId, buildSample('speed', 300, new Date(T0 + SECOND / 2), undefined)),
      ])
      expect(result.windows).toHaveLength(windows.length)
    }
  })
})
