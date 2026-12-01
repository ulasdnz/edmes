import { buildAuthContextCacheKey } from '@mes/auth'
import { runInContext } from '@mes/core'
import { createStreamConsumer, type StreamGap } from '@mes/events'
import { cacheDel, cacheDelPattern, sharedCacheDel } from '../lib/cache.js'
import { invalidateUserName } from '../lib/internal-api/user.client.js'
import { invalidateActivePhysicalIds } from '../lib/internal-api/work-center.client.js'
import { logger } from '../lib/logger.js'
import { streamClient } from '../lib/redis.js'
import {
  dropAllKept,
  dropKept,
  lateSampleDrop,
  type Reach,
  workCenterOfKeptTag,
} from '../modules/oee/kept-passes.js'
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

// A change's announced span (spec 6.3), or all time for an event that predates it
type Affected = { from: string; to: string | null }
const spanOf = (affected?: Affected) =>
  affected
    ? { from: new Date(affected.from), to: affected.to === null ? null : new Date(affected.to) }
    : { from: null, to: null }

// Drops the kept passes of the event's work center the change reaches (closed-period figures spec,
// 6.2)
const dropFor =
  (reach: Reach) =>
  async (data: { workCenterId: string; affected?: Affected }): Promise<void> => {
    await dropKept({ workCenterId: data.workCenterId, reach, ...spanOf(data.affected) })
  }

// A change that reaches every work center for all time
const dropEverywhere =
  (reach: Reach) =>
  async (_data?: unknown): Promise<void> => {
    await dropKept({ workCenterId: null, reach, from: null, to: null })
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
      // Its type, tag bindings or productivity mode may have changed: history follows them
      await dropKept({ workCenterId: data.workCenterId, reach: 'all', from: null, to: null })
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
      // A sample stored after a kept pass of its work center ended changes that pass (spec 6.4)
      const late = lateSampleDrop(data.tagId, new Date(data.occurredAt))
      if (late) await dropKept(late)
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
    'tag.updated': async (data: { tagId: string }) => {
      const workCenterId = workCenterOfKeptTag(data.tagId)
      if (workCenterId) await dropKept({ workCenterId, reach: 'all', from: null, to: null })
    },
  },
  'events.production': {
    'job_order.started': dropFor('all'),
    'job_order.ended': dropFor('all'),
    'scrap_entry.created': dropFor('all'),
    'scrap_entry.updated': dropFor('all'),
    'scrap_entry.deleted': dropFor('all'),
    'quantity_adjustment.created': dropFor('all'),
    'quantity_adjustment.updated': dropFor('all'),
    'quantity_adjustment.deleted': dropFor('all'),
    'product_standard.created': dropFor('all'),
    'product_standard.updated': dropFor('all'),
    'product_standard.deleted': dropFor('all'),
    // The chart's series are grouped by unit symbol
    'product.updated': async (data: { productId: string; uomChanged?: boolean }) => {
      if (data.uomChanged !== false) await dropEverywhere('production')()
    },
    'uom.updated': async (data: { uomId: string; symbolChanged?: boolean }) => {
      if (data.symbolChanged !== false) await dropEverywhere('production')()
    },
    '*': async () => {},
  },
  // Performance reads its own stream like the others, so every drop takes one path (spec 6.3)
  'events.performance': {
    'planned_stop.created': dropFor('all'),
    'planned_stop.updated': dropFor('all'),
    'planned_stop.started': dropFor('all'),
    'planned_stop.closed': dropFor('all'),
    'planned_stop.cancelled': dropFor('all'),
    'planned_stop.deleted': dropFor('all'),
    // Unplanned stops reach OEE alone: the plan never reads them
    'unplanned_stop.opened': dropFor('full'),
    'unplanned_stop.updated': dropFor('full'),
    'unplanned_stop.closed': dropFor('full'),
    // A conversion records a planned stop, which the plan subtracts
    'unplanned_stop.converted': dropFor('all'),
    // Reasons decide what counts against OEE; the plan reads none (spec 6.1)
    'reason.created': dropEverywhere('full'),
    'reason.updated': dropEverywhere('full'),
    'reason.deleted': dropEverywhere('full'),
    'policy.updated': async (data: { workCenterId: string | null }) => {
      await dropKept({ workCenterId: data.workCenterId, reach: 'full', from: null, to: null })
    },
    '*': async () => {},
  },
}

// An entry that may be lost may have reached any kept pass; user events reach none (spec 6.6)
const onGap = async (gap: StreamGap): Promise<void> => {
  if (gap.stream !== 'events.user') await dropAllKept(`gap on ${gap.stream}: ${gap.reason}`)
}

const consumer = createStreamConsumer({
  redis: streamClient,
  group: SERVICE_GROUP,
  consumer: CONSUMER_ID,
  streams,
  logger,
  runInContext: (traceId, fn) => runInContext({ traceId, ip: 'internal' }, fn),
  onGap,
})

// The tag map is seeded from the cursors before the consumer starts, so the samples of work centers
// processed before are routed at once; the refresh from work-center runs in the background. What
// happened to kept passes while the service was down is unknown to it, so it drops them all first
// (spec 6.6)
export const initSubscribers = async () => {
  await dropAllKept('start')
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

export const __test__ = { streams, onGap }
