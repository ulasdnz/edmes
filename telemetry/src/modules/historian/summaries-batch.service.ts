import { logger } from '../../lib/logger.js'
import EdgeDevice from '../edge-device/edge-device.model.js'
import { getHistorianCollection } from '../ingestion/historian.repository.js'
import Tag from '../tag/tag.model.js'
import TagType from '../tag-type/tag-type.model.js'
import { calculateProducedMulti, type ProducedMultiResult } from './calculations/counter.calc.js'
import { calculateSpeedAvgMulti, type SpeedMultiResult } from './calculations/speed.calc.js'
import type { SummaryBatchRequest } from './summaries-batch.validators.js'

export interface SummaryItem {
  produced?: ProducedMultiResult
  speed?: SpeedMultiResult
  latest?: { value: number; occurredAt: string; unit: string | null } | null
  device?: { status: 'online' | 'offline' | 'unknown' } | null
  error?: { code: string }
}

interface TagInfo {
  _id: { toString(): string }
  behavior: 'counter' | 'speed' | 'binary'
  tagTypeId?: { toString(): string } | null
  binding?: { deviceKey: string } | null
}

type DeviceStatus = 'online' | 'offline' | 'unknown'

// Whether the item asks for something its tag cannot give: the item then answers the error alone
const mismatch = (item: SummaryBatchRequest, behavior: TagInfo['behavior']): string | null => {
  if (item.produced && behavior !== 'counter') return 'historian.counter_only'
  if (item.speed && behavior !== 'speed') return 'historian.speed_only'
  return null
}

const readLatest = async (tagId: string, unit: string | null, stats: { documentsRead: number }) => {
  const sample = await getHistorianCollection(tagId).findOne<{ value: number; occurredAt: Date }>(
    {},
    { sort: { occurredAt: -1 }, projection: { _id: 0, value: 1, occurredAt: 1 } },
  )
  if (!sample) return null
  stats.documentsRead++
  return { value: sample.value, occurredAt: sample.occurredAt.toISOString(), unit }
}

/**
 * Summarizes many tags in one call. The tags are read with one `find`, the edge devices of the
 * items that ask for `device` and the tag types of those that ask for `latest` with one more
 * each, whatever the number of items; the windows of each item go through the multi-window
 * calculations, all items in parallel.
 */
export const getSummariesBatch = async (
  items: SummaryBatchRequest[],
): Promise<Record<string, SummaryItem | null>> => {
  const stats = { documentsRead: 0 }

  const tags = await Tag.find({ _id: { $in: items.map(item => item.tagId) } })
    .select('behavior tagTypeId binding.deviceKey')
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

  const typeIds = new Set<string>()
  for (const item of items) {
    const typeId = item.latest ? tagById.get(item.tagId)?.tagTypeId : undefined
    if (typeId) typeIds.add(typeId.toString())
  }
  const tagTypes =
    typeIds.size > 0
      ? await TagType.find({ _id: { $in: [...typeIds] } })
          .select('unit')
          .lean<Array<{ _id: { toString(): string }; unit?: string | null }>>()
      : []
  stats.documentsRead += tagTypes.length
  const unitByTypeId = new Map(tagTypes.map(type => [type._id.toString(), type.unit ?? null]))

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
          readLatest(
            item.tagId,
            (tag.tagTypeId ? unitByTypeId.get(tag.tagTypeId.toString()) : null) ?? null,
            stats,
          ).then(r => {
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
