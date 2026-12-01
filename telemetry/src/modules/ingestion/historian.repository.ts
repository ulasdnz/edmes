import mongoose from 'mongoose'

export interface CounterSample {
  occurredAt: Date
  value: number
  prevValue: number | null
  prevTs: Date | null
  prev2Value: number | null
  prev2Ts: Date | null
  reset: boolean
}

export interface SpeedSample {
  occurredAt: Date
  value: number
  prevValue: number | null
  prevTs: Date | null
  // value x milliseconds from the tag's first stored sample to this one, 0 for the first
  cumArea: number
  // 1 for the tag's first stored sample, then one more for each
  seq: number
}

export interface BinarySample {
  occurredAt: Date
  value: number
  prevValue: number | null
  prevTs: Date | null
}

export type HistorianSample = CounterSample | SpeedSample | BinarySample

const getCollectionName = (tagId: string) => `tag_samples_${tagId}`

const historianCollectionInit = new Map<string, Promise<void>>()

export const initializeHistorianCollection = async (tagId: string): Promise<void> => {
  const collectionName = getCollectionName(tagId)
  const collection = mongoose.connection.db!.collection(collectionName)
  await collection.createIndex({ occurredAt: 1 }, { name: 'occurredAt_1' })
  // Counter summaries seek the reset samples; the index holds only those, so it stays tiny
  await collection.createIndex(
    { occurredAt: 1 },
    { name: 'occurredAt_1_reset', partialFilterExpression: { reset: true } },
  )
}

const ensureHistorianCollectionInitialized = async (tagId: string): Promise<void> => {
  const existing = historianCollectionInit.get(tagId)
  if (existing) {
    await existing
    return
  }

  const initPromise = initializeHistorianCollection(tagId).catch(error => {
    historianCollectionInit.delete(tagId)
    throw error
  })

  historianCollectionInit.set(tagId, initPromise)
  await initPromise
}

export const getHistorianCollection = (tagId: string) => {
  return mongoose.connection.db!.collection(getCollectionName(tagId))
}

// MongoDB kills a query whose collection changes under it: among others when a collection it read
// as missing appears, as a tag's first sample creates it. The collection is there for a second run.
const QUERY_PLAN_KILLED = 175

// An aggregate on the database that reads tags' collections through `$lookup`
export const aggregateHistorian = async <T extends mongoose.mongo.Document>(
  pipeline: mongoose.mongo.Document[],
): Promise<T[]> => {
  const run = () => (mongoose.connection.db as mongoose.mongo.Db).aggregate<T>(pipeline).toArray()
  try {
    return await run()
  } catch (error) {
    if ((error as { code?: unknown }).code !== QUERY_PLAN_KILLED) throw error
    return run()
  }
}

export const insertSample = async (tagId: string, sample: HistorianSample): Promise<void> => {
  await ensureHistorianCollectionInitialized(tagId)
  const collection = getHistorianCollection(tagId)
  await collection.insertOne(sample)
}
