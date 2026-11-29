import type { DownstreamTarget } from '../request-metrics.js'

/**
 * How long one call to each service may take before it counts as unreachable, as a stopped service
 * does, so a hung or overloaded service holds the viewers of a shared load this long instead of
 * undici's 300 s. Each is twice the slowest call of that client seen in the four measurement runs
 * under the compose limits over 30 days of history, rounded up to two figures
 * (docs/performance/monitoring-baseline.md, "After, under compose limits"):
 * - production: slowest 15,260 ms (the chart's last30Days chunks), 31,000 ms;
 * - telemetry: slowest 10,307 ms (the same), 21,000 ms;
 * - work-center: slowest 1,192 ms, 2,400 ms;
 * - user: slowest 94 ms (the operators' names), 190 ms.
 * Tests shorten them.
 */
export const callDeadlineMs: Record<DownstreamTarget, number> = {
  production: 31_000,
  telemetry: 21_000,
  'work-center': 2_400,
  user: 190,
}

// The call's own deadline, ended earlier by the caller's signal when it has one
export function deadlineSignal(target: DownstreamTarget, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(callDeadlineMs[target])
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
