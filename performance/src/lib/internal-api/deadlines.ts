import type { DownstreamTarget } from '../request-metrics.js'

/**
 * How long one call to each service may take before it counts as unreachable, as a stopped service
 * does, so a hung or overloaded service holds the viewers of a shared load this long instead of
 * undici's 300 s. Sized with the screens open together (owner, 2026-11-30: "Eşzamanlı ölçümle
 * boyutla"; Ruling 52): twice the largest of
 *   (a) the slowest call performance saw in the measurement runs with no call cut (every deadline
 *       lifted to 290,000 ms): the concurrent harness's reference, (a), (b), (c) and (c′) once and
 *       (c) and (c′) twice more, under the compose limits over 30 days of history;
 *   (b) the calls cut in the earlier concurrent runs, as lower bounds;
 *   (c) performance's longest event-loop hold in any run on mains power, 4,924 ms (one 30-day chart,
 *       the concurrent re-measure of 2026-11-30): a call in flight during a hold is seen as at
 *       least the hold,
 * rounded up to two figures, and never lowered (docs/performance/monitoring-baseline.md, "The call
 * deadlines with the screens open together"):
 * - production: (a) 16,990 ms, the 30-day chart in (c′), so 34,000 ms (was 31,000);
 * - telemetry: (a) 9,904 ms, the 30-day chart in (c′), would give 20,000 ms, under the 21,000 ms
 *   it had from the runs one request at a time, which stays;
 * - work-center: (c) 4,924 ms, above (b) 2,604 ms (last7Days cut in (c)) and (a) 1,912 ms
 *   (last7Days in (c′)), so 9,900 ms (was 2,400);
 * - user: (c) 4,924 ms, above (a) 888 ms (the operators' names) and (b) 367 ms, so 9,900 ms (was
 *   190). The load of operators logging in at once is added in user-service's own session.
 * Tests shorten them.
 */
export const callDeadlineMs: Record<DownstreamTarget, number> = {
  production: 34_000,
  telemetry: 21_000,
  'work-center': 9_900,
  user: 9_900,
}

// The call's own deadline, ended earlier by the caller's signal when it has one
export function deadlineSignal(target: DownstreamTarget, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(callDeadlineMs[target])
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
