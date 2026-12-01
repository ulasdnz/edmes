// The shift-change login burst against one user-service build, as the monitoring baseline runs it:
// user-service in a container built from its Dockerfile under its docker-compose.yml limits, with
// MongoDB and Redis from docker-compose.yml; 400 operators log in at once while the names call
// (performance's getUserNames for the 400 ids) and /health/live run back to back.
// Added here: the longest event-loop hold (a preloaded monitor) and the container's CPU from cgroup.
//
// From the repository root, after pnpm install, with Docker running (docs/performance/login-burst.md):
// node e2e/login-burst/login-burst.mjs --label <name> [--repo <checkout>] [--out <dir>]
//   [--env K=V ...] [--operators 400]
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)
const HARNESS = dirname(fileURLToPath(import.meta.url))
// A laptop on battery runs about half as fast. Win32_Battery BatteryStatus: 2 is mains power, 1 is
// on battery; elsewhere the run records unknown.
const powerState = () =>
  run('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_Battery).BatteryStatus'])
    .then(r => r.stdout.trim())
    .catch(() => 'unknown')
const { values: args } = parseArgs({
  options: {
    repo: { type: 'string', default: resolve(HARNESS, '../..') },
    label: { type: 'string' },
    out: { type: 'string', default: resolve(HARNESS, '../logs/login-burst') },
    env: { type: 'string', multiple: true, default: [] },
    operators: { type: 'string', default: '400' },
    'skip-build': { type: 'boolean', default: false },
  },
})
const REPO = resolve(args.repo)
const OUT = resolve(args.out, args.label)
mkdirSync(OUT, { recursive: true })
const OPERATORS = Number(args.operators)
const require = createRequire(resolve(REPO, 'e2e/package.json'))
const { GenericContainer, Network, Wait } = require('testcontainers')

const PORT = 39100
const INTERNAL_TOKEN = 'e2e-internal-api-token-at-least-32-chars'
const ADMIN = { email: 'admin@e2e.test', password: 'E2e-Admin-2026' }
const OPERATOR_PASSWORD = 'E2e-Operator-2026'
const log = (...a) => console.log(new Date().toISOString(), ...a)

// ── docker-compose.yml ───────────────────────────────────────────────────────
const composeLines = readFileSync(resolve(REPO, 'docker-compose.yml'), 'utf8').split(/\r?\n/)
const composeBlock = service => {
  const start = composeLines.indexOf(`  ${service}:`)
  const end = composeLines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l))
  return composeLines.slice(start + 1, end < 0 ? undefined : end)
}
const composeImage = service =>
  composeBlock(service)
    .find(l => l.startsWith('    image: '))
    .slice('    image: '.length)
    .trim()
const composeEnvironment = service => {
  const lines = composeBlock(service)
  const start = lines.indexOf('    environment:')
  const env = {}
  if (start < 0) return env
  for (const line of lines.slice(start + 1)) {
    if (/^ {4}\S/.test(line)) break
    const m = line.match(/^ {6}- ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (m) env[m[1]] = m[2]
  }
  return env
}
const userBlock = composeBlock('user').join('\n')
const LIMITS = {
  cpu: Number(/^ {10}cpus: '([\d.]+)'$/m.exec(userBlock)[1]),
  memory: Number(/^ {10}memory: (\d+)M$/m.exec(userBlock)[1]) / 1024,
}

// ── helpers ──────────────────────────────────────────────────────────────────
const stats = values => {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const at = q => s[Math.min(s.length - 1, Math.floor(q * s.length))]
  return { n: s.length, min: s[0], median: at(0.5), p95: at(0.95), max: s[s.length - 1] }
}
async function inChunks(items, size, task) {
  const out = []
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(task))))
  }
  return out
}

async function buildImage(tag) {
  const out = createWriteStream(resolve(OUT, 'image-build.log'))
  const build = spawn('docker', ['build', '-f', 'user/Dockerfile', '-t', tag, '.'], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  build.stdout.pipe(out, { end: false })
  build.stderr.pipe(out, { end: false })
  const code = await new Promise(done => build.once('close', done))
  await new Promise(done => out.end(done))
  if (code !== 0) throw new Error(`image build failed, see ${OUT}/image-build.log`)
}

// ── run ──────────────────────────────────────────────────────────────────────
const power = await powerState()
const { stdout: sha } = await run('git', ['-C', REPO, 'rev-parse', 'HEAD'])
// Uncommitted changes to user-service go into the image too, so the run records them
const { stdout: variantDiff } = await run(
  'git',
  ['-C', REPO, 'diff', 'HEAD', '--', 'user', 'pnpm-lock.yaml'],
  { maxBuffer: 64 * 1024 * 1024 },
)
writeFileSync(resolve(OUT, 'variant.diff'), variantDiff)
const extraEnv = Object.fromEntries(
  args.env.map(kv => [kv.split('=')[0], kv.slice(kv.indexOf('=') + 1)]),
)
const tag = `edmes-burst-user:${args.label}`
log(`label ${args.label}, commit ${sha.trim()}, power ${power}, env ${JSON.stringify(extraEnv)}`)
if (!args['skip-build']) {
  log('building image')
  await buildImage(tag)
}

const network = await new Network().start()
const started = []
let userId
try {
  const [mongo, redis] = await Promise.all([
    new GenericContainer(composeImage('mongodb'))
      .withEnvironment(composeEnvironment('mongodb'))
      .withNetwork(network)
      .withNetworkAliases('mongodb')
      .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
      .start(),
    new GenericContainer(composeImage('redis'))
      .withNetwork(network)
      .withNetworkAliases('redis')
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start(),
  ])
  started.push(mongo, redis)
  const monitor = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), 'loop-monitor.mjs'),
    'utf8',
  )
  const user = await new GenericContainer(tag)
    .withNetwork(network)
    .withNetworkAliases('user')
    .withEnvironment({
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      JWT_SECRET: 'e2e-jwt-secret',
      INTERNAL_API_TOKEN: INTERNAL_TOKEN,
      MONGO_INDEX_STRATEGY: 'ensure',
      PLANT_TIMEZONE: 'Europe/Istanbul',
      SYSTEM_ADMIN_BOOTSTRAP_ENABLED: 'true',
      SYSTEM_ADMIN_EMAIL: ADMIN.email,
      SYSTEM_ADMIN_PASSWORD: ADMIN.password,
      PORT: String(PORT),
      MONGO_URI: 'mongodb://mongodb:27017/e2e-user',
      REDIS_URL: 'redis://redis:6379',
      INTERNAL_API_USER: `http://user:${PORT}`,
      NODE_OPTIONS: '--import=/measure/loop-monitor.mjs',
      ...extraEnv,
    })
    .withCopyContentToContainer([
      { content: monitor, target: '/measure/loop-monitor.mjs', mode: 0o644 },
    ])
    .withExposedPorts(PORT)
    .withResourcesQuota(LIMITS)
    .withWaitStrategy(Wait.forHttp('/health/ready', PORT).forStatusCode(200))
    .withStartupTimeout(120_000)
    .start()
  started.unshift(user)
  userId = user.getId()
  const base = `http://${user.getHost()}:${user.getMappedPort(PORT)}`
  log(`user-service ready at ${base}, limits ${JSON.stringify(LIMITS)}`)

  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`)
    return json?.data ?? json
  }
  const session = await call('POST', '/api/v1/auth/login', ADMIN)
  const auth = { authorization: `Bearer ${session.token}` }
  const runTag = Date.now().toString(36)
  const role = await call(
    'POST',
    '/api/v1/roles',
    { name: `Burst operator ${runTag}`, permissions: ['accessOperatorPanel'] },
    auth,
  )
  log(`seeding ${OPERATORS} operators`)
  const seedStart = Date.now()
  const operators = await inChunks(
    Array.from({ length: OPERATORS }, (_, k) => k),
    8,
    async k => {
      const email = `burst-${runTag}-${k}@e2e.test`
      const created = await call(
        'POST',
        '/api/v1/users',
        {
          username: `burst-${runTag}-${k}`,
          name: 'Operator',
          surname: `Burst${k + 1}`,
          email,
          password: OPERATOR_PASSWORD,
          isActivated: true,
          roles: [role._id],
          workCenterIds: [],
        },
        auth,
      )
      return { id: created._id, email }
    },
  )
  const seedMs = Date.now() - seedStart
  log(`seeded in ${seedMs} ms`)

  // ── the burst, driven from a container on the compose network ─────────────
  const driverImage = /^FROM (\S+) AS runner$/m.exec(
    readFileSync(resolve(REPO, 'user/Dockerfile'), 'utf8'),
  )[1]
  writeFileSync(
    resolve(OUT, 'burst-input.json'),
    JSON.stringify({
      host: 'user',
      port: PORT,
      internalToken: INTERNAL_TOKEN,
      password: OPERATOR_PASSWORD,
      ids: operators.map(o => o.id),
      operators,
    }),
  )
  const powerBefore = await powerState()
  log(`burst (power ${powerBefore})`)
  const driver = await run(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      network.getName(),
      '-v',
      `${HARNESS}:/measure-code:ro`,
      '-v',
      `${OUT}:/measure:ro`,
      driverImage,
      'node',
      '/measure-code/burst-driver.mjs',
    ],
    { maxBuffer: 256 * 1024 * 1024 },
  )
  const powerAfter = await powerState()
  const burst = JSON.parse(driver.stdout)
  const { burstStart, clearedAt, logins, namesBefore, namesDuring, namesAfter, liveDuring } = burst
  const clearedMs = clearedAt - burstStart
  log(`cleared in ${clearedMs} ms (power ${powerAfter})`)
  await sleep(1500) // one more loop-stat line after the burst

  const { stdout: logOut, stderr: logErr } = await run('docker', ['logs', userId], {
    maxBuffer: 256 * 1024 * 1024,
  })
  writeFileSync(resolve(OUT, 'user.stdout.log'), logOut)
  writeFileSync(resolve(OUT, 'user.stderr.log'), logErr)
  const loopStats = logErr
    .split('\n')
    .filter(l => l.startsWith('loop-stat '))
    .map(l => JSON.parse(l.slice('loop-stat '.length)))
  const errorLines = `${logOut}\n${logErr}`.split('\n').filter(l => /"level":\s*"error"/.test(l))
  // A report covers the second before it: the holds that ended inside the burst
  const inBurst = loopStats.filter(
    s => s.maxHoldEndedAt >= burstStart && s.maxHoldEndedAt <= clearedAt + 1000,
  )
  const longestHold = inBurst.reduce((a, b) => (b.maxHoldMs > a.maxHoldMs ? b : a), {
    maxHoldMs: 0,
  })
  // The reports that bracket the burst: the last one before it and the first one after it
  const before = loopStats.filter(s => s.at <= burstStart).at(-1)
  const after = loopStats.find(s => s.at >= clearedAt)
  const window = loopStats.filter(s => s.at >= burstStart && s.at <= clearedAt + 1000)

  const during = namesDuring.filter(s => s.atMs < clearedMs)
  const liveIn = liveDuring.filter(s => s.atMs < clearedMs)
  const peak = arr => arr.reduce((a, b) => (b.ms > a.ms ? b : a), arr[0] ?? { ms: 0, atMs: 0 })
  const results = {
    label: args.label,
    commit: sha.trim(),
    power: { atStart: power, beforeBurst: powerBefore, afterBurst: powerAfter },
    env: extraEnv,
    limits: LIMITS,
    operators: OPERATORS,
    seedMs,
    loginStatuses: logins.reduce((by, l) => {
      by[l.status] = (by[l.status] ?? 0) + 1
      return by
    }, {}),
    clearedMs,
    loginMs: stats(logins.map(l => l.endMs - l.startMs)),
    names: {
      before: stats(namesBefore.map(s => s.ms)),
      encoding: namesBefore[0].encoding,
      duringFirst: during[0] ?? null,
      duringPeak: peak(during),
      duringLast: during.at(-1) ?? null,
      during: stats(during.map(s => s.ms)),
      duringFailed: during.filter(s => !s.ok).length,
      after: stats(namesAfter.map(s => s.ms)),
    },
    live: {
      duringPeak: peak(liveIn),
      during: stats(liveIn.map(s => s.ms)),
      duringFailed: liveIn.filter(s => s.status !== 200).length,
    },
    eventLoop: {
      longestHoldMs: longestHold.maxHoldMs,
      longestHoldEndedAtMs: longestHold.maxHoldEndedAt
        ? longestHold.maxHoldEndedAt - burstStart
        : null,
      holdsPerSecond: inBurst.map(s => s.maxHoldMs),
    },
    cpu:
      before?.cgroup && after?.cgroup
        ? {
            // the whole container (every thread) from the report before the burst to the one after
            cgroupCpuMs: Math.round((after.cgroup.usageUs - before.cgroup.usageUs) / 1000),
            throttledMs: Math.round((after.cgroup.throttledUs - before.cgroup.throttledUs) / 1000),
            throttledPeriods: after.cgroup.throttledPeriods - before.cgroup.throttledPeriods,
            processCpuMs: after.cpuMs - before.cpuMs,
            windowMs: after.at - before.at,
          }
        : null,
    memory: {
      peakMb: Math.max(...window.map(s => s.cgroup?.memoryPeakMb ?? 0)),
      maxCurrentMb: Math.max(...window.map(s => s.cgroup?.memoryMb ?? 0)),
      rssMaxMb: Math.max(...window.map(s => s.rssMb)),
    },
    errorLines: errorLines.length,
  }
  writeFileSync(resolve(OUT, 'results.json'), JSON.stringify(results, null, 2))
  writeFileSync(resolve(OUT, 'samples.json'), JSON.stringify({ ...burst, loopStats }, null, 2))
  log(
    JSON.stringify({ ...results, eventLoop: { ...results.eventLoop, holdsPerSecond: undefined } }),
  )
} finally {
  for (const c of started) await c.stop().catch(() => undefined)
  await network.stop().catch(() => undefined)
}
