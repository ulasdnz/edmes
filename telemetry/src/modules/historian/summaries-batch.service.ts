import { logger } from '../../lib/logger.js'
import EdgeDevice from '../edge-device/edge-device.model.js'
import { getHistorianCollection } from '../ingestion/historian.repository.js'
import Tag from '../tag/tag.model.js'
import { calculateProducedMulti, type ProducedMultiResult } from './calculations/counter.calc.js'
import { calculateSpeedAvgMulti, type SpeedMultiResult } from './calculations/speed.calc.js'
import type { SummaryBatchRequest } from './summaries-batch.validators.js'

export interface SummaryItem {
  produced?: ProducedMultiResult
  speed?: SpeedMultiResult
  latest?: { value: number; occurredAt: string } | null
  device?: { status: 'online' | 'offline' | 'unknown' } | null
  error?: { code: string }
}

interface TagInfo {
  _id: { toString(): string }
  behavior: 'counter' | 'speed' | 'binary'
  binding?: { deviceKey: string } | null
}

type DeviceStatus = 'online' | 'offline' | 'unknown'

// Whether the item asks for something its tag cannot give: the item then answers the error alone
const mismatch = (item: SummaryBatchRequest, behavior: TagInfo['behavior']): string | null => {
  if (item.produced && behavior !== 'counter') return 'historian.counter_only'
  if (item.speed && behavior !== 'speed') return 'historian.speed_only'
  return null
}

const readLatest = async (tagId: string, stats: { documentsRead: number }) => {
  const sample = await getHistorianCollection(tagId).findOne<{ value: number; occurredAt: Date }>(
    {},
    { sort: { occurredAt: -1, _id: -1 }, projection: { _id: 0, value: 1, occurredAt: 1 } },
  )
  if (!sample) return null
  stats.documentsRead++
  return { value: sample.value, occurredAt: sample.occurredAt.toISOString() }
}

/**
 * Summarizes many tags in one call. The tags are read with one `find` and the edge devices of the
 * items that ask for `device` with one more, whatever the number of items; the windows of each
 * item go through the multi-window calculations, all items in parallel.
 */
export const getSummariesBatch = async (
  items: SummaryBatchRequest[],
): Promise<Record<string, SummaryItem | null>> => {
  const stats = { documentsRead: 0 }

  const tags = await Tag.find({ _id: { $in: items.map(item => item.tagId) } })
    .select('behavior binding.deviceKey')
    .lean<TagInfo[]>()
  stats.documentsRead += tags.length
  const tagById = new Map(tags.map(tag => [tag._id.toString(), tag]))

  const deviceKeys = new Set<string>()
  for (const item of items) {
    const deviceKey = item.device ? tagById.get(item.tagId)?.binding?.deviceKey : undefined
    if (deviceKey) deviceKeys.add(deviceKey)
  }
  const devices =
    deviceKeys.size > 0
      ? await EdgeDevice.find({ deviceKey: { $in: [...deviceKeys] } })
          .select('deviceKey status')
          .lean<Array<{ deviceKey: string; status: DeviceStatus }>>()
      : []
  stats.documentsRead += devices.length
  const statusByKey = new Map(devices.map(device => [device.deviceKey, device.status]))

  let windowCount = 0
  const entries = await Promise.all(
    items.map(async (item): Promise<[string, SummaryItem | null]> => {
      const tag = tagById.get(item.tagId)
      if (!tag) return [item.tagId, null]

      const code = mismatch(item, tag.behavior)
      if (code) return [item.tagId, { error: { code } }]

      const summary: SummaryItem = {}
      const jobs: Array<Promise<void>> = []
      if (item.produced) {
        windowCount += item.produced.length
        jobs.push(
          calculateProducedMulti(item.tagId, item.produced, stats).then(r => {
            summary.produced = r
          }),
        )
      }
      if (item.speed) {
        windowCount += item.speed.length
        jobs.push(
          calculateSpeedAvgMulti(item.tagId, item.speed, stats).then(r => {
            summary.speed = r
          }),
        )
      }
      if (item.latest) {
        jobs.push(
          readLatest(item.tagId, stats).then(r => {
            summary.latest = r
          }),
        )
      }
      if (item.device) {
        const deviceKey = tag.binding?.deviceKey
        const status = deviceKey ? statusByKey.get(deviceKey) : undefined
        summary.device = status ? { status } : null
      }
      await Promise.all(jobs)
      return [item.tagId, summary]
    }),
  )

  logger.info('Summaries batch answered', {
    event: 'historian.summary_batch',
    tags: items.length,
    windows: windowCount,
    documentsRead: stats.documentsRead,
  })

  return Object.fromEntries(entries)
}
