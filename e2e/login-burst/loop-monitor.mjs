// Preloaded into user-service (NODE_OPTIONS=--import) during the login-burst measurement only.
// Every second it writes one stderr line: the longest time the event loop went without running a
// 10 ms timer, the loop-delay histogram's maximum, the process's CPU time so far, and the
// container's cgroup CPU and memory counters.
import { readFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { isMainThread } from 'node:worker_threads'

// NODE_OPTIONS reaches worker threads too; only the main thread's loop serves HTTP
if (isMainThread) {
  const RESOLUTION_MS = 10
  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  histogram.enable()

  const cgroup = () => {
    try {
      const cpu = Object.fromEntries(
        readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8')
          .trim()
          .split('\n')
          .map(l => l.split(' '))
          .map(([k, v]) => [k, Number(v)]),
      )
      return {
        usageUs: cpu.usage_usec,
        throttledUs: cpu.throttled_usec,
        throttledPeriods: cpu.nr_throttled,
        memoryMb: Math.round(
          Number(readFileSync('/sys/fs/cgroup/memory.current', 'utf8')) / 1048576,
        ),
        memoryPeakMb: Math.round(
          Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8')) / 1048576,
        ),
      }
    } catch {
      return null
    }
  }

  let last = performance.now()
  let maxHoldMs = 0
  let maxHoldEndedAt = 0
  setInterval(() => {
    const now = performance.now()
    const hold = now - last - RESOLUTION_MS
    if (hold > maxHoldMs) {
      maxHoldMs = hold
      maxHoldEndedAt = Date.now()
    }
    last = now
  }, RESOLUTION_MS).unref()

  setInterval(() => {
    const cpu = process.cpuUsage()
    process.stderr.write(
      `loop-stat ${JSON.stringify({
        at: Date.now(),
        maxHoldMs: Math.round(maxHoldMs),
        maxHoldEndedAt,
        delayMaxMs: Math.round(histogram.max / 1e6),
        delayP99Ms: Math.round(histogram.percentile(99) / 1e6),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
        rssMb: Math.round(process.memoryUsage.rss() / 1048576),
        cgroup: cgroup(),
      })}\n`,
    )
    maxHoldMs = 0
    histogram.reset()
  }, 1000).unref()
}
