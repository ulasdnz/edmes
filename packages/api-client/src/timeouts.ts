import type { paths } from './paths'

// The monitoring reads compute for much longer than any other request. Each value is twice the
// slowest answer measured on mains power under the compose limits (400 work centers of a plant of
// 460, 30 days of history), rounded up to two figures: the rule of performance's call deadlines.
// They are to shrink once the store of closed-period figures lands: derive them again then, as
// docs/performance/monitoring-baseline.md, "The web client's timeouts", says.

// Reads of the current shift: 2 x 32,347 ms, the Live floor's request beside long loads (sliced-1's
// (c), 2026-12-01). Also more than the 46,000 ms performance waits for production, so an answer with
// a failed section arrives.
const CURRENT_MS = 65_000
// Reads that wait behind history loads: 2 x 83,426 ms, the chart's last7Days beside long loads
const HISTORY_MS = 170_000
// 2 x 267,930 ms, the slowest of three last30Days charts asked for at once
const LAST_30_DAYS_MS = 540_000

type Query = Record<string, unknown>

const monitoringTimeouts: Partial<Record<keyof paths, (query: Query) => number>> = {
  // The previous shift's figures are a history load; every other section is current
  '/monitoring/work-centers': ({ include }) =>
    String(include ?? '')
      .split(',')
      .some(section => section.trim() === 'oeePrevious')
      ? HISTORY_MS
      : CURRENT_MS,
  // It compares with the previous shift
  '/monitoring/plant': () => HISTORY_MS,
  '/monitoring/production': ({ range }) => {
    if (range === 'currentShift') return CURRENT_MS
    return range === 'last30Days' ? LAST_30_DAYS_MS : HISTORY_MS
  },
}

// The endpoints with a timeout of their own
export const ownTimeoutPaths: readonly string[] = Object.keys(monitoringTimeouts)

// undefined for an endpoint with no timeout of its own
export function endpointTimeoutMs(schemaPath: string, query: Query = {}): number | undefined {
  return monitoringTimeouts[schemaPath as keyof paths]?.(query)
}
