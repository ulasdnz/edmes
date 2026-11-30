import type { DownstreamTarget } from '../request-metrics.js'

/**
 * How long one call to each service may take before it counts as unreachable, as a stopped service
 * does, so a hung or overloaded service holds the viewers of a shared load this long instead of
 * undici's 300 s. Sized with the screens open together (owner, 2026-11-30: "Eşzamanlı ölçümle
 * boyutla"; Rulings 52 and 53): twice the largest of
 *   (a) the slowest call performance saw, uncut, in the concurrent harness's runs of (c) and (c′) on
 *       mains power under the compose limits over 30 days of history: the earlier concurrent
 *       re-measure, three runs with every deadline lifted to 290,000 ms (the first with the
 *       reference, (a) and (b) too), one at the earlier deadlines and two at the values the lifted
 *       runs first gave;
 *   (b) the calls cut in the earlier concurrent runs, as lower bounds;
 *   (c) performance's longest event-loop hold in any run on mains power, 5,214 ms (the production
 *       chart's last7Days in (c′)): a call in flight during a hold is seen as at least the hold,
 * rounded up to two figures, and never lowered (docs/performance/monitoring-baseline.md, "The call
 * deadlines with the screens open together"):
 * - production: (a) 19,510 ms, the production chart's last30Days in the earlier concurrent
 *   re-measure, so 40,000 ms (was 31,000);
 * - telemetry: (a) 11,884 ms, the production chart's last7Days in (c′), so 24,000 ms (was 21,000);
 * - work-center: (c) 5,214 ms, above (b) 2,604 ms (last7Days cut in (c)) and (a) 1,912 ms
 *   (last7Days in (c′)), so 11,000 ms (was 2,400);
 * - user: (c) 5,214 ms, above (a) 888 ms (the operators' names) and (b) 378 ms, so 11,000 ms (was
 *   190). The load of operators logging in at once is added in user-service's own session.
 * Tests shorten them.
 */
export const callDeadlineMs: Record<DownstreamTarget, number> = {
  production: 40_000,
  telemetry: 24_000,
  'work-center': 11_000,
  user: 11_000,
}

// The call's own deadline, ended earlier by the caller's signal when it has one
export function deadlineSignal(target: DownstreamTarget, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(callDeadlineMs[target])
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
