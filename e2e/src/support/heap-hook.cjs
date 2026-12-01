// Measurement only: after each major GC that leaves the heap at a new maximum, writes the live
// sampled allocations by site (the last three frames) as one heap.prof line.
const inspector = require('node:inspector')
const { PerformanceObserver, constants } = require('node:perf_hooks')
const session = new inspector.Session()
session.connect()
session.post('HeapProfiler.startSampling', { samplingInterval: 16384 })
let max = 0
new PerformanceObserver(list => {
  for (const e of list.getEntries()) {
    if (e.detail?.kind !== constants.NODE_PERFORMANCE_GC_MAJOR) continue
    const used = process.memoryUsage().heapUsed
    if (used <= max + 2 ** 20) continue
    max = used
    session.post('HeapProfiler.getSamplingProfile', (err, r) => {
      if (err) return
      const sites = new Map()
      let total = 0
      const walk = (node, path) => {
        const f = node.callFrame
        const here = [
          ...path,
          `${f.functionName || '(anon)'} ${f.url.replace(/^.*\/(dist|node_modules)\//, '$1/')}:${f.lineNumber + 1}`,
        ].slice(-3)
        if (node.selfSize > 0) {
          const key = here.join(' < ')
          sites.set(key, (sites.get(key) ?? 0) + node.selfSize)
          total += node.selfSize
        }
        for (const c of node.children ?? []) walk(c, here)
      }
      walk(r.profile.head, [])
      const top = [...sites]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 14)
        .map(([site, bytes]) => ({ mb: Math.round((bytes / 2 ** 20) * 10) / 10, site }))
      process.stdout.write(
        `${JSON.stringify({ event: 'heap.prof', at: new Date().toISOString(), usedMb: Math.round(used / 2 ** 20), sampledMb: Math.round(total / 2 ** 20), top })}\n`,
      )
    })
  }
}).observe({ entryTypes: ['gc'] })
