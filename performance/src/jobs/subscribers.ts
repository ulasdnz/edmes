import { buildAuthContextCacheKey } from '@mes/auth'
import { runInContext } from '@mes/core'
import { createStreamConsumer } from '@mes/events'
import { cacheDel, cacheDelPattern, sharedCacheDel } from '../lib/cache.js'
import { invalidateUserName } from '../lib/internal-api/user.client.js'
import { invalidateActivePhysicalIds } from '../lib/internal-api/work-center.client.js'
import { logger } from '../lib/logger.js'
import { streamClient } from '../lib/redis.js'
import { handleRunModeSample } from '../modules/run-mode/run-mode.processor.js'
import { requestRefresh, seedFromCursors, syncWorkCenter, workCenterForTag } from './tag-map.js'

const SERVICE_GROUP = 'performance-service'
const CONSUMER_ID = `performance-${process.pid}`

// Run-mode tags warned about as not binary, until one of their samples is binary again
const notBinaryTags = new Set<string>()

const syncWorkCenterEvent = async (data: { workCenterId: string }) => {
  await invalidateActivePhysicalIds()
  await syncWorkCenter(data.workCenterId)
}

const dropAllShifts = async () => {
  await invalidateActivePhysicalIds()
  await cacheDelPattern('shift:v1:*')
}

// The auth context and the cached display name both follow the user record
const dropUserCaches = async (data: { userId: string }) => {
  // user-service bumped the generation before it emitted this; a bump here as well would only
  // split the loads that share one generation, so a plain delete is enough
  await sharedCacheDel(buildAuthContextCacheKey(data.userId))
  await invalidateUserName(data.userId)
  logger.debug('Invalidated auth context and name caches', {
    event: 'cache.auth_context.invalidated',
    userId: data.userId,
  })
}

const streams = {
  'events.user': {
    'user.updated': dropUserCaches,
    'user.deleted': dropUserCaches,
  },
  // Each one reads the work center from work-center, so the order they arrive in does not matter.
  // Every event of the stream, handled or not, drops the cached list of active physical work
  // centers: whether a work center is in it is what most of them change
  'events.work_center': {
    'work_center.created': syncWorkCenterEvent,
    // Its default shifts feed the effective schedule, as a calendar does
    'work_center.updated': async (data: { workCenterId: string }) => {
      await cacheDel(`shift:v1:${data.workCenterId}`)
      await syncWorkCenterEvent(data)
    },
    'work_center.reactivated': syncWorkCenterEvent,
    'work_center.archived': syncWorkCenterEvent,
    'work_center.deleted': syncWorkCenterEvent,
    'work_center.metric_composition.changed': syncWorkCenterEvent,
    'work_center.schedule.changed': async (data: { workCenterId: string }) => {
      await invalidateActivePhysicalIds()
      await cacheDel(`shift:v1:${data.workCenterId}`)
    },
    // These two name a shift, not the work centers whose calendars use it
    'work_center.shift.updated': dropAllShifts,
    'work_center.shift.deleted': dropAllShifts,
    '*': async () => {
      await invalidateActivePhysicalIds()
    },
  },
  'events.telemetry': {
    'tag.value.recorded': async (data: {
      tagId: string
      behavior?: string
      value: number
      occurredAt: string
      previousOccurredAt: string | null
    }) => {
      const workCenterId = workCenterForTag(data.tagId)
      if (!workCenterId) return
      // Only a binary tag says whether the machine runs. Work-center binds any tag, and checking the
      // binding is its own concern
      if (data.behavior !== undefined && data.behavior !== 'binary') {
        if (notBinaryTags.has(data.tagId)) return
        notBinaryTags.add(data.tagId)
        logger.warn('Run-mode tag is not binary; its samples are not decided', {
          event: 'run_mode.sample.not_binary',
          workCenterId,
          runModeTagId: data.tagId,
          behavior: data.behavior,
        })
        return
      }
      notBinaryTags.delete(data.tagId)
      await handleRunModeSample({
        workCenterId,
        runModeTagId: data.tagId,
        value: data.value,
        occurredAt: new Date(data.occurredAt),
        previousOccurredAt: data.previousOccurredAt ? new Date(data.previousOccurredAt) : null,
      })
    },
  },
}

const consumer = createStreamConsumer({
  redis: streamClient,
  group: SERVICE_GROUP,
  consumer: CONSUMER_ID,
  streams,
  logger,
  runInContext: (traceId, fn) => runInContext({ traceId, ip: 'internal' }, fn),
})

// The tag map is seeded from the cursors before the consumer starts, so the samples of work centers
// processed before are routed at once; the refresh from work-center runs in the background
export const initSubscribers = async () => {
  await seedFromCursors()
  requestRefresh()
  consumer.start().catch(err => {
    logger.error('Stream consumer crashed', {
      event: 'events.consumer.crashed',
      error: err instanceof Error ? err.message : err,
    })
  })
}

export const shutdownSubscribers = async (): Promise<void> => {
  await consumer.stop()
}

export const __test__ = { streams }
