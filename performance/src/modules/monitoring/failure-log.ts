import { CustomError } from '@mes/core'
import { logger } from '../../lib/logger.js'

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
