import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import { CustomError, getTraceId } from '@mes/core'
import { config } from '../../config/index.js'
import { logger } from '../logger.js'
import { countDownstreamCall } from '../request-metrics.js'

// The most work centers one call of a work-center batch route accepts
export const WORK_CENTER_BATCH_LIMIT = 200

export function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

const unreachable = () => new CustomError(503, 'error.work_center_unreachable')

/**
 * One counted HTTP attempt to a work-center batch route. These routes always answer 200 with data,
 * so a 404 means work-center has no such route and is a failure, not an empty answer; so is any
 * other non-2xx answer, an answer without data or a failed fetch.
 */
export async function requestWorkCenter<T>(path: string, init?: RequestInit): Promise<T> {
  try {
    countDownstreamCall('work-center')
    const res = await fetch(`${config.INTERNAL_API_WORK_CENTER}${path}`, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        'x-trace-id': getTraceId() ?? '',
        [INTERNAL_TOKEN_HEADER]: config.INTERNAL_API_TOKEN,
        'content-type': 'application/json',
        accept: 'application/json',
      },
    })
    if (!res.ok) {
      logger.warn('Work center internal fetch failed', {
        event: 'internal_api.work_center.fetch_failed',
        status: res.status,
        path,
      })
      throw unreachable()
    }
    const body = (await res.json()) as { data?: T }
    if (body.data === undefined || body.data === null) throw unreachable()
    return body.data
  } catch (err) {
    if (err instanceof CustomError) throw err
    logger.warn('Work center internal fetch errored', {
      event: 'internal_api.work_center.fetch_errored',
      path,
      error: err instanceof Error ? err.message : err,
    })
    throw unreachable()
  }
}
