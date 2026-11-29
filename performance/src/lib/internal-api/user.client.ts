import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import { CustomError, getTraceId } from '@mes/core'
import { config } from '../../config/index.js'
import { cacheDel, cacheGet, cacheSet } from '../cache.js'
import { logger } from '../logger.js'
import { countCache, countDownstreamCall } from '../request-metrics.js'
import { deadlineSignal } from './deadlines.js'
import { chunked } from './work-center-request.client.js'

// The most users one call of the user batch route accepts
const USER_NAMES_BATCH_LIMIT = 500

const CACHE_TTL = 300

const unreachable = () => new CustomError(503, 'error.user_unreachable')

const cacheKey = (id: string) => `user-name:v1:${id}`

interface UserName {
  name: string
  surname: string
}

// One counted HTTP attempt to user. A 404 means user has no such route; it is a failure, as is any
// other non-2xx answer, an answer without data or a failed fetch
async function requestUserNames(ids: string[]): Promise<Record<string, UserName | null>> {
  const path = '/internal/v1/users/names:batch'
  const done = countDownstreamCall('user')
  try {
    const res = await fetch(`${config.INTERNAL_API_USER}${path}`, {
      method: 'POST',
      signal: deadlineSignal('user'),
      body: JSON.stringify({ ids }),
      headers: {
        'x-trace-id': getTraceId() ?? '',
        [INTERNAL_TOKEN_HEADER]: config.INTERNAL_API_TOKEN,
        'content-type': 'application/json',
        accept: 'application/json',
      },
    })
    if (!res.ok) {
      logger.warn('User internal fetch failed', {
        event: 'internal_api.user.fetch_failed',
        status: res.status,
        path,
      })
      throw unreachable()
    }
    const body = (await res.json()) as { data?: Record<string, UserName | null> }
    if (body.data === undefined || body.data === null) throw unreachable()
    return body.data
  } catch (err) {
    if (err instanceof CustomError) throw err
    logger.warn('User internal fetch errored', {
      event: 'internal_api.user.fetch_errored',
      path,
      error: err instanceof Error ? err.message : err,
    })
    throw unreachable()
  } finally {
    done()
  }
}

/**
 * The display names ("Name Surname") of many users, null for an unknown id. Cached names come from
 * `user-name:v1:{id}`; the rest are read in calls of at most 500 ids sent in parallel and cached for
 * 300 s. An unknown id is cached too, as `{ name: null }`: an ObjectId is never reused, and
 * `user.deleted` drops the entry. One failed call fails the whole one.
 */
export async function getUserNames(ids: string[]): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {}
  const cached = await Promise.all(
    [...new Set(ids)].map(
      async id => [id, await cacheGet<{ name: string | null }>(cacheKey(id))] as const,
    ),
  )
  const misses: string[] = []
  for (const [id, entry] of cached) {
    countCache(entry !== null)
    if (entry !== null) result[id] = entry.name
    else misses.push(id)
  }

  const answers = await Promise.all(
    chunked(misses, USER_NAMES_BATCH_LIMIT).map(chunk => requestUserNames(chunk)),
  )
  await Promise.all(
    answers.flatMap(answer =>
      Object.entries(answer).map(async ([id, user]) => {
        const name = user ? `${user.name} ${user.surname}` : null
        result[id] = name
        await cacheSet(cacheKey(id), { name }, CACHE_TTL)
      }),
    ),
  )
  return result
}

export async function invalidateUserName(userId: string): Promise<void> {
  await cacheDel(cacheKey(userId))
}
