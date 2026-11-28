import { cacheDel, cacheGet, cacheSet, cacheWrapDedup } from '../cache.js'
import { countCache } from '../request-metrics.js'
import {
  chunked,
  requestWorkCenter,
  WORK_CENTER_BATCH_LIMIT,
} from './work-center-request.client.js'

export interface WorkCenterSnapshot {
  _id: string
  code?: string
  name?: string
  type: string
  productivityMode?: string
  status?: string
  tagBindings?: {
    runModeTagId?: string
    speedTagId?: string
    productionCounterTagId?: string
  }
  metricComposition?: unknown
}

const CACHE_TTL = 300

const ACTIVE_PHYSICAL_KEY = 'wc-ids:v1:active-physical'

const cacheKey = (id: string) => `wc:${id}`

export async function getById(workCenterId: string): Promise<WorkCenterSnapshot | null> {
  return cacheWrapDedup<WorkCenterSnapshot | null>(cacheKey(workCenterId), CACHE_TTL, () =>
    requestWorkCenter<WorkCenterSnapshot>(
      `/internal/v1/work-centers/${workCenterId}`,
      { method: 'GET' },
      { nullOnNotFound: true, logContext: { workCenterId } },
    ),
  )
}

export async function invalidate(workCenterId: string): Promise<void> {
  await cacheDel(cacheKey(workCenterId))
}

/**
 * The snapshots of many work centers: cached ones come from `wc:{id}`, the rest from batch calls of
 * at most 200 ids sent in parallel, then cached. An unknown id is null and is not cached. One
 * failed call fails the whole one.
 */
export async function getWorkCentersByIds(
  ids: string[],
): Promise<Record<string, WorkCenterSnapshot | null>> {
  const result: Record<string, WorkCenterSnapshot | null> = {}
  const cached = await Promise.all(
    [...new Set(ids)].map(
      async id => [id, await cacheGet<WorkCenterSnapshot>(cacheKey(id))] as const,
    ),
  )
  const misses: string[] = []
  for (const [id, snapshot] of cached) {
    countCache(snapshot !== null)
    if (snapshot !== null) result[id] = snapshot
    else misses.push(id)
  }

  const answers = await Promise.all(
    chunked(misses, WORK_CENTER_BATCH_LIMIT).map(chunk =>
      requestWorkCenter<Record<string, WorkCenterSnapshot | null>>(
        '/internal/v1/work-centers:batch',
        { method: 'POST', body: JSON.stringify({ ids: chunk }) },
      ),
    ),
  )
  await Promise.all(
    answers.flatMap(answer =>
      Object.entries(answer).map(async ([id, snapshot]) => {
        result[id] = snapshot
        if (snapshot) await cacheSet(cacheKey(id), snapshot, CACHE_TTL)
      }),
    ),
  )
  return result
}

// The ids of every physical work center that is not archived, cached for 300 s; every
// work_center.* event deletes the entry
export async function getActivePhysicalIds(): Promise<string[]> {
  return cacheWrapDedup<string[]>(ACTIVE_PHYSICAL_KEY, CACHE_TTL, () =>
    requestWorkCenter<string[]>('/internal/v1/work-centers/active-physical'),
  )
}

export async function invalidateActivePhysicalIds(): Promise<void> {
  await cacheDel(ACTIVE_PHYSICAL_KEY)
}
