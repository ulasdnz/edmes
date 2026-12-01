/**
 * The longest, in ms, a load's synchronous work (computing passes, building contexts and call bodies,
 * serialising cache parts) runs before it lets the event loop serve what waits: other requests,
 * run-mode samples, stop writes, readiness checks. It is the resolution the requests' event-loop
 * delay is sampled at (request-metrics.ts), so a hold a request sees from a load is at most one slice
 * and the item that ends it. A yield when nothing waits costs one setImmediate turn, microseconds.
 * docs/performance/monitoring-baseline.md, "What held the event loop, and slices", measures it.
 * Tests change it.
 */
export const sliceLimits = { ms: 10 }

/**
 * A clock for one piece of work: await the function it returns between items. It answers at once
 * while the work has run less than sliceLimits.ms since its last yield, and otherwise after a
 * setImmediate turn, in which every callback and I/O already waiting runs.
 */
export function slicer(): () => Promise<void> {
  let since = performance.now()
  return async () => {
    if (performance.now() - since < sliceLimits.ms) return
    await new Promise<void>(resolve => setImmediate(resolve))
    since = performance.now()
  }
}
