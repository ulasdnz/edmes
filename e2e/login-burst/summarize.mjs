// Tabulates results/<dir>/*/results.json as one Markdown table, in label order
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const dir = resolve(process.argv[2])
const rows = readdirSync(dir, { withFileTypes: true })
  .filter(d => d.isDirectory() && existsSync(resolve(dir, d.name, 'results.json')))
  .map(d => JSON.parse(readFileSync(resolve(dir, d.name, 'results.json'), 'utf8')))
  .sort((a, b) => a.label.localeCompare(b.label))

const s = ms => (ms == null ? '–' : ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`)
const power = p => (typeof p === 'object' ? [p.atStart, p.beforeBurst, p.afterBurst].join('/') : p)
console.log(
  '| Variant | Power | Burst clears | Names first / peak / last | Names median | /health/live peak | Longest loop hold | CPU (cgroup) | Mem peak | 200s |',
)
console.log('|---|---|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  const n = r.names
  console.log(
    `| ${r.label} | ${power(r.power)} | ${s(r.clearedMs)} | ${s(n.duringFirst?.ms)} / ${s(n.duringPeak?.ms)} (at ${s(n.duringPeak?.atMs)}) / ${s(n.duringLast?.ms)} | ${s(n.during?.median)} | ${s(r.live.duringPeak?.ms)} (at ${s(r.live.duringPeak?.atMs)}) | ${s(r.eventLoop.longestHoldMs)} | ${s(r.cpu?.cgroupCpuMs)} | ${r.memory.peakMb} MB | ${r.loginStatuses['200'] ?? 0}/${r.operators} |`,
  )
}
