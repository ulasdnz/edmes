import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import { CustomError, getTraceId } from '@mes/core'
import { config } from '../../config/index.js'
import { logger } from '../logger.js'
import { countDownstreamCall } from '../request-metrics.js'
import { deadlineSignal } from './deadlines.js'

// The most work centers one call of a work-center batch route accepts
export const WORK_CENTER_BATCH_LIMIT = 200

export function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

const unreachable = () => new CustomError(503, 'error.work_center_unreachable')

export interface RequestOptions {
  // Answer null for a 404 and for an answer without data, instead of failing. For the read of one
  // work center, where 404 means there is no such work center
  nullOnNotFound?: boolean
  // The fields of the failure log lines in place of the path, for a caller whose log lines name
  // the work center
  logContext?: Record<string, unknown>
}

/**
 * One counted HTTP attempt to work-center, the one path of every call to it. By default a 404 means
 * work-center has no such route and is a failure, not an empty answer; so is any other non-2xx
 * answer, an answer without data or a failed fetch.
 */
export async function requestWorkCenter<T>(
  path: string,
  init?: RequestInit,
  options?: { nullOnNotFound?: false; logContext?: Record<string, unknown> },
): Promise<T>
export async function requestWorkCenter<T>(
  path: string,
  init: RequestInit | undefined,
  options: { nullOnNotFound: true; logContext?: Record<string, unknown> },
): Promise<T | null>
export async function requestWorkCenter<T>(
  path: string,
  init?: RequestInit,
  { nullOnNotFound = false, logContext }: RequestOptions = {},
): Promise<T | null> {
  const done = countDownstreamCall('work-center')
  try {
    const res = await fetch(`${config.INTERNAL_API_WORK_CENTER}${path}`, {
      ...init,
      signal: deadlineSignal('work-center', init?.signal),
      headers: {
        ...(init?.headers ?? {}),
        'x-trace-id': getTraceId() ?? '',
        [INTERNAL_TOKEN_HEADER]: config.INTERNAL_API_TOKEN,
        'content-type': 'application/json',
        accept: 'application/json',
      },
    })
    if (nullOnNotFound && res.status === 404) return null
    // Unreachable is not "no such work center"
    if (!res.ok) {
      logger.warn('Work center internal fetch failed', {
        event: 'internal_api.work_center.fetch_failed',
        status: res.status,
        ...(logContext ?? { path }),
      })
      throw unreachable()
    }
    const body = (await res.json()) as { data?: T }
    if (body.data === undefined || body.data === null) {
      if (nullOnNotFound) return null
      throw unreachable()
    }
    return body.data
  } catch (err) {
    if (err instanceof CustomError) throw err
    logger.warn('Work center internal fetch errored', {
      event: 'internal_api.work_center.fetch_errored',
      ...(logContext ?? { path }),
      error: err instanceof Error ? err.message : err,
    })
    throw unreachable()
  } finally {
    done()
  }
}
