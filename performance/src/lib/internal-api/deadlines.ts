import type { DownstreamTarget } from '../request-metrics.js'

/**
 * How long one call to each service may take before it counts as unreachable, as a stopped service
 * does, so a hung or overloaded service holds the viewers of a shared load this long instead of
 * undici's 300 s. Sized from measured runs: twice the larger of the slowest call performance saw,
 * uncut, and performance's longest event-loop hold (a call in flight during a hold is seen as at
 * least the hold), rounded up to two figures. Re-measured, and may go down, only when the code that
 * holds performance's event loop changes (owner, 2026-12-01); otherwise never lowered.
 *
 * Measured after the slices (lib/slices.ts) with the concurrent harness, plant of 460, 30 days,
 * compose limits, runs sliced-1 (single, reference, (a), (b), (c), (c′)) and sliced-2 ((c), (c′))
 * of 2026-12-01 (docs/performance/monitoring-baseline.md, "What held the event loop, and slices").
 * The longest hold was 1,498 ms (5,214 ms before):
 * - production: 22,692 ms, sliced-1's (c), 18,758 ms of it inside production at 0.5 CPU serving the
 *   history chunks, so 46,000 ms (was 40,000). To be measured again once the store of closed-period
 *   figures takes that load off production;
 * - telemetry: 11,799 ms, sliced-1's (c), so 24,000 ms (unchanged);
 * - work-center: 3,418 ms, sliced-1's (c′), so 6,900 ms (was 11,000);
 * - user: the hold, 1,498 ms, above the operators' names call (98 ms) and the argon2 login burst's
 *   names-call peak (1,318 ms, user-service's own session; twice it is 2,636 ms), so 3,000 ms (was
 *   11,000).
 * Tests shorten them.
 */
export const callDeadlineMs: Record<DownstreamTarget, number> = {
  production: 46_000,
  telemetry: 24_000,
  'work-center': 6_900,
  user: 3_000,
}

// The call's own deadline, ended earlier by the caller's signal when it has one
export function deadlineSignal(target: DownstreamTarget, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(callDeadlineMs[target])
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
