import { CustomError } from '@mes/core'
import { logger } from '../../lib/logger.js'
import { isTagKindMismatch, TAG_KIND_MISMATCH } from '../oee/oee.compute.js'

const UNAVAILABLE = 'monitoring.section_unavailable'

// The code a work center's failed pass shows: its tag's mismatch, which only a change of its binding
// fixes, or monitoring.section_unavailable
export const passErrorCode = (error: unknown): string =>
  isTagKindMismatch(error) ? TAG_KIND_MISMATCH : UNAVAILABLE

/**
 * One line for a section or part that failed. A CustomError is a known failure, such as a dependency
 * that did not answer, and logs a warn. Anything else is a programming error: it is logged as
 * unexpected, at error level with its stack (CLAUDE.md "Error Handling"). The answer is the same.
 */
export function logFailure(message: string, fields: Record<string, unknown>, error: unknown): void {
  if (error instanceof CustomError) {
    logger.warn(message, { event: 'monitoring.section_failed', ...fields, error: error.message })
    return
  }
  logger.error(message, {
    event: 'error.unexpected',
    ...fields,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  })
}

export type Exclusion = { code: string; workCenterIds: string[]; cause: unknown }

/**
 * The failed passes of a plant figure. A failed read the passes needed (an outage) comes back as
 * `failure`, and the figure is absent: it is complete or absent while a dependency is down. Without
 * one, the work centers whose own pass failed are left out of the figure (owner, 2026-11-29): one
 * entry per code, the work centers in the order given, with the first failure as its cause.
 */
export function excludedOf(
  outcomes: Array<{ workCenterId: string; error: unknown; outage: boolean }>,
): { failure: { error: unknown } | null; excluded: Exclusion[] } {
  const outage = outcomes.find(o => o.outage)
  if (outage) return { failure: outage, excluded: [] }
  const byCode = new Map<string, Exclusion>()
  for (const { workCenterId, error } of outcomes) {
    const code = passErrorCode(error)
    const known = byCode.get(code) ?? { code, workCenterIds: [], cause: error }
    if (!known.workCenterIds.includes(workCenterId)) known.workCenterIds.push(workCenterId)
    byCode.set(code, known)
  }
  return { failure: null, excluded: [...byCode.values()] }
}
