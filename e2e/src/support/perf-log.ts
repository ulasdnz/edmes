import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { inject } from 'vitest'

export type LogLine = { event: string; timestamp: string; [field: string]: unknown }

// The performance service's JSON log lines of the run that carry the event, written at or after
// `since`. The service writes its log to a pipe, so the file can lag a moment behind the request.
export async function readPerformanceLog(event: string, since: Date): Promise<LogLine[]> {
  const log = await readFile(resolve(inject('logDir'), 'performance.log'), 'utf8')
  return log
    .split('\n')
    .flatMap(line => {
      try {
        return [JSON.parse(line) as LogLine]
      } catch {
        return []
      }
    })
    .filter(
      entry => entry.event === event && new Date(entry.timestamp).getTime() >= since.getTime(),
    )
}
