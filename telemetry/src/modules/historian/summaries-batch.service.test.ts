import { setupMongoDatabase } from '@mes/testing'
import { Types } from 'mongoose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../../lib/logger.js'
import EdgeDevice from '../edge-device/edge-device.model.js'
import { ingestValue } from '../ingestion/ingestion.pipeline.js'
import Tag from '../tag/tag.model.js'
import TagType from '../tag-type/tag-type.model.js'
import { calculateProducedMulti } from './calculations/counter.calc.js'
import { calculateSpeedAvgMulti } from './calculations/speed.calc.js'
import { getSummariesBatch } from './summaries-batch.service.js'

setupMongoDatabase()

afterEach(() => {
  vi.restoreAllMocks()
})

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 9, 28, 6, minute, second))
const win = (from: Date, to: Date) => ({ from, to })

const createTag = (behavior: 'counter' | 'speed' | 'binary', deviceKey?: string) =>
  Tag.create({
    name: `${behavior} ${new Types.ObjectId()}`,
    tagTypeId: new Types.ObjectId(),
    behavior,
    ...(deviceKey ? { binding: { deviceKey } } : {}),
  })

// 10 strokes a minute: the counter goes up by one every 6 seconds from 06:00 to 06:02
const createCounter = async (deviceKey?: string) => {
  const tag = await createTag('counter', deviceKey)
  for (let stroke = 0; stroke <= 20; stroke++) {
    await ingestValue(tag, 1000 + stroke, at(0, stroke * 6))
  }
  return tag
}

// 300 a minute from 06:00, 400 from 06:30
const createSpeed = async () => {
  const tag = await createTag('speed')
  await ingestValue(tag, 300, at(0))
  await ingestValue(tag, 400, at(30))
  return tag
}

const createDevice = (deviceKey: string, status: 'online' | 'offline' | 'unknown') =>
  EdgeDevice.create({ name: `device ${deviceKey}`, deviceKey, ipAddress: '10.0.0.1', status })

describe('getSummariesBatch', () => {
  it('answers produced and speed as the single-tag functions do for the same windows', async () => {
    const counter = await createCounter()
    const speed = await createSpeed()
    const unknownId = new Types.ObjectId().toString()
    const producedWindows = [win(at(0), at(1)), win(at(1), at(1, 30))]
    const speedWindows = [win(at(0), at(30)), win(at(30), at(60))]

    const data = await getSummariesBatch([
      { tagId: counter.id, produced: producedWindows },
      { tagId: speed.id, speed: speedWindows },
      { tagId: unknownId, latest: true },
    ])

    expect(data[counter.id]).toEqual({
      produced: await calculateProducedMulti(counter.id, producedWindows),
    })
    expect(data[speed.id]).toEqual({
      speed: await calculateSpeedAvgMulti(speed.id, speedWindows),
    })
    expect(data[unknownId]).toBeNull()
    expect(Object.keys(data)).toEqual([counter.id, speed.id, unknownId])
  })

  it('answers each of overlapping windows on its own', async () => {
    const counter = await createCounter()
    const windows = [win(at(0), at(1)), win(at(0, 30), at(1, 30))]

    const data = await getSummariesBatch([{ tagId: counter.id, produced: windows }])

    expect(data[counter.id]?.produced?.windows.map(w => w.value)).toEqual([10, 10])
  })

  it('answers latest as the last sample with an instant ending in Z, null for a tag without samples', async () => {
    const counter = await createCounter()
    const empty = await createTag('counter')

    const data = await getSummariesBatch([
      { tagId: counter.id, latest: true },
      { tagId: empty.id, latest: true },
    ])

    expect(data[counter.id]).toEqual({
      latest: { value: 1020, occurredAt: at(2).toISOString(), unit: null },
    })
    expect(data[counter.id]?.latest?.occurredAt.endsWith('Z')).toBe(true)
    expect(data[empty.id]).toEqual({ latest: null })
  })

  it('answers the unit of the tag type with the latest value', async () => {
    const tagType = await TagType.create({ name: `Speed ${new Types.ObjectId()}`, unit: 'm/min' })
    const tag = await Tag.create({
      name: 'Loom speed',
      tagTypeId: tagType._id,
      behavior: 'speed',
    })
    await ingestValue(tag, 312.5, at(1))

    const data = await getSummariesBatch([{ tagId: tag.id, latest: true }])

    expect(data[tag.id]).toEqual({
      latest: { value: 312.5, occurredAt: at(1).toISOString(), unit: 'm/min' },
    })
  })

  it('answers unit null when the tag type has none', async () => {
    const tagType = await TagType.create({ name: `Plain ${new Types.ObjectId()}` })
    const tag = await Tag.create({
      name: 'Loom speed',
      tagTypeId: tagType._id,
      behavior: 'speed',
    })
    await ingestValue(tag, 312.5, at(1))

    const data = await getSummariesBatch([{ tagId: tag.id, latest: true }])

    expect(data[tag.id]).toEqual({
      latest: { value: 312.5, occurredAt: at(1).toISOString(), unit: null },
    })
  })

  it('reads no tag type for items that do not ask for latest', async () => {
    const tagType = await TagType.create({ name: `Speed ${new Types.ObjectId()}`, unit: 'm/min' })
    const tag = await Tag.create({
      name: 'Press counter',
      tagTypeId: tagType._id,
      behavior: 'counter',
    })
    await ingestValue(tag, 1000, at(0))
    await ingestValue(tag, 1010, at(1))
    const typeFind = vi.spyOn(TagType, 'find')
    const info = vi.spyOn(logger, 'info')

    await getSummariesBatch([{ tagId: tag.id, produced: [win(at(0), at(1))] }])

    expect(typeFind).not.toHaveBeenCalled()
    const calls = info.mock.calls as unknown as Array<[string, Record<string, unknown>]>
    const line = calls.find(([, meta]) => meta?.event === 'historian.summary_batch')
    // 1 tag + 2 counter samples, no tag type
    expect(line?.[1].documentsRead).toBe(3)
  })

  it('reads the tag types of many tags of one type with one find', async () => {
    const tagType = await TagType.create({ name: `Speed ${new Types.ObjectId()}`, unit: 'm/min' })
    const tags = await Promise.all(
      Array.from({ length: 5 }, (_, n) =>
        Tag.create({ name: `Loom ${n}`, tagTypeId: tagType._id, behavior: 'speed' }),
      ),
    )
    for (const tag of tags) await ingestValue(tag, 300, at(1))
    const typeFind = vi.spyOn(TagType, 'find')
    const info = vi.spyOn(logger, 'info')

    const data = await getSummariesBatch(
      tags.map(tag => ({ tagId: tag.id, latest: true as const })),
    )

    expect(typeFind).toHaveBeenCalledTimes(1)
    for (const tag of tags) expect(data[tag.id]?.latest?.unit).toBe('m/min')
    const calls = info.mock.calls as unknown as Array<[string, Record<string, unknown>]>
    const line = calls.find(([, meta]) => meta?.event === 'historian.summary_batch')
    // 5 tags + 1 tag type + 5 latest samples
    expect(line?.[1].documentsRead).toBe(11)
  })

  it('answers device as the status of the edge device whose deviceKey the tag carries', async () => {
    await createDevice('press-1', 'online')
    await createDevice('press-2', 'offline')
    await createDevice('press-3', 'unknown')
    const a = await createTag('counter', 'press-1')
    const b = await createTag('counter', 'press-2')
    const c = await createTag('counter', 'press-3')

    const data = await getSummariesBatch([
      { tagId: a.id, device: true },
      { tagId: b.id, device: true },
      { tagId: c.id, device: true },
    ])

    expect(data[a.id]).toEqual({ device: { status: 'online' } })
    expect(data[b.id]).toEqual({ device: { status: 'offline' } })
    expect(data[c.id]).toEqual({ device: { status: 'unknown' } })
  })

  it('answers device null for a tag without a binding and for a tag whose device is missing', async () => {
    const unbound = await createTag('counter')
    const orphan = await createTag('counter', 'gone-device')

    const data = await getSummariesBatch([
      { tagId: unbound.id, device: true },
      { tagId: orphan.id, device: true },
    ])

    expect(data[unbound.id]).toEqual({ device: null })
    expect(data[orphan.id]).toEqual({ device: null })
  })

  it('answers only the parts the item asked for, and an empty window list as an empty result', async () => {
    const counter = await createCounter()

    const data = await getSummariesBatch([{ tagId: counter.id, produced: [], latest: true }])

    expect(data[counter.id]).toEqual({
      produced: { windows: [], total: 0 },
      latest: { value: 1020, occurredAt: at(2).toISOString(), unit: null },
    })
    expect(data[counter.id]).not.toHaveProperty('speed')
    expect(data[counter.id]).not.toHaveProperty('device')
  })

  it('answers an item that asks for nothing as an empty summary', async () => {
    const counter = await createCounter()

    const data = await getSummariesBatch([{ tagId: counter.id }])

    expect(data[counter.id]).toEqual({})
  })

  it('answers produced asked of a non-counter tag as that item error, and answers the others', async () => {
    const counter = await createCounter()
    const speed = await createSpeed()
    const binary = await createTag('binary')
    const windows = [win(at(0), at(1))]

    const data = await getSummariesBatch([
      { tagId: speed.id, produced: windows, latest: true },
      { tagId: binary.id, produced: windows },
      { tagId: counter.id, produced: windows },
    ])

    expect(data[speed.id]).toEqual({ error: { code: 'historian.counter_only' } })
    expect(data[binary.id]).toEqual({ error: { code: 'historian.counter_only' } })
    expect(data[counter.id]?.produced?.total).toBe(10)
  })

  it('answers speed asked of a non-speed tag as that item error', async () => {
    const counter = await createCounter()

    const data = await getSummariesBatch([{ tagId: counter.id, speed: [win(at(0), at(1))] }])

    expect(data[counter.id]).toEqual({ error: { code: 'historian.speed_only' } })
  })

  it('reads the tags with one find and the devices with one find, whatever the number of items', async () => {
    await createDevice('line-1', 'online')
    const tags = await Promise.all(Array.from({ length: 5 }, () => createCounter('line-1')))
    const tagFind = vi.spyOn(Tag, 'find')
    const deviceFind = vi.spyOn(EdgeDevice, 'find')
    const tagFindOne = vi.spyOn(Tag, 'findOne')
    const tagFindById = vi.spyOn(Tag, 'findById')

    await getSummariesBatch(
      tags.map(tag => ({ tagId: tag.id, produced: [win(at(0), at(1))], device: true })),
    )

    expect(tagFind).toHaveBeenCalledTimes(1)
    expect(deviceFind).toHaveBeenCalledTimes(1)
    expect(tagFindOne).not.toHaveBeenCalled()
    expect(tagFindById).not.toHaveBeenCalled()
  })

  it('does not read devices when no item asks for one', async () => {
    const counter = await createCounter('line-2')
    const deviceFind = vi.spyOn(EdgeDevice, 'find')

    await getSummariesBatch([{ tagId: counter.id, latest: true }])

    expect(deviceFind).not.toHaveBeenCalled()
  })

  it('logs one historian.summary_batch line with the tags, the windows and the documents read', async () => {
    await createDevice('line-3', 'online')
    const counter = await createCounter('line-3')
    const speed = await createSpeed()
    const info = vi.spyOn(logger, 'info')

    await getSummariesBatch([
      {
        tagId: counter.id,
        produced: [win(at(0), at(1)), win(at(1), at(2))],
        latest: true,
        device: true,
      },
      { tagId: speed.id, speed: [win(at(0), at(30))] },
      { tagId: new Types.ObjectId().toString(), latest: true },
    ])

    const calls = info.mock.calls as unknown as Array<[string, Record<string, unknown>]>
    const lines = calls.filter(([, meta]) => meta?.event === 'historian.summary_batch')
    expect(lines).toHaveLength(1)
    // 2 tags + 1 device + 1 latest sample + 4 counter samples (first and last of two
    // windows, no baseline: the first samples carry a prevValue) + 2 speed samples (the last at or before
    // 06:30 and before 06:00) = 10
    expect(lines[0][1]).toEqual({
      event: 'historian.summary_batch',
      tags: 3,
      windows: 3,
      documentsRead: 10,
    })
  })
})
