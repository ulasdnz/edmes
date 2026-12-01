// Runs in a container on the compose network, where performance's calls to user-service come from.
// Every login opens a connection of its own, as 400 operator terminals do; the names call keeps one
// keep-alive connection, as performance's pool to user-service does; /health/live opens a new
// connection each time, as a healthcheck does. No probe can wait behind a login on a shared
// connection. Prints one JSON document with every sample on stdout.
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import zlib from 'node:zlib'

const input = JSON.parse(readFileSync('/measure/burst-input.json', 'utf8'))
const HOST = input.host
const PORT = input.port

function request(agent, method, path, body, headers = {}) {
  return new Promise(resolve => {
    const t0 = performance.now()
    const done = extra => resolve({ ms: Math.round(performance.now() - t0), ...extra })
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        host: HOST,
        port: PORT,
        method,
        path,
        agent,
        headers: {
          ...(data && { 'content-type': 'application/json', 'content-length': data.length }),
          ...headers,
        },
      },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () =>
          done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        )
        res.on('error', e => done({ status: 0, error: String(e) }))
      },
    )
    req.on('error', e => done({ status: 0, error: String(e) }))
    if (data) req.write(data)
    req.end()
  })
}

const namesAgent = new http.Agent({ keepAlive: true, maxSockets: 1 })
const liveAgent = new http.Agent({ keepAlive: false })
const loginAgent = new http.Agent({ keepAlive: false, maxSockets: Number.POSITIVE_INFINITY })

// performance's getUserNames: undici's fetch asks for gzip, so user-service compresses the answer
const names = async () => {
  const r = await request(
    namesAgent,
    'POST',
    '/internal/v1/users/names:batch',
    { ids: input.ids },
    { 'x-internal-token': input.internalToken, 'accept-encoding': 'gzip, deflate' },
  )
  let ok = false
  try {
    const raw = r.headers?.['content-encoding'] === 'gzip' ? zlib.gunzipSync(r.body) : r.body
    ok = r.status === 200 && Object.keys(JSON.parse(raw.toString()).data ?? {}).length > 0
  } catch {}
  return {
    ms: r.ms,
    ok,
    status: r.status,
    encoding: r.headers?.['content-encoding'] ?? null,
    error: r.error,
  }
}
const sequential = async n => {
  const out = []
  for (let i = 0; i < n; i++) out.push(await names())
  return out
}

const namesBefore = await sequential(20)
await sleep(2000)

let bursting = true
const burstStart = Date.now()
const probe = async task => {
  const samples = []
  while (bursting) {
    const atMs = Date.now() - burstStart
    samples.push({ ...(await task()), atMs })
  }
  return samples
}
const namesProbe = probe(names)
const liveProbe = probe(async () => {
  const r = await request(liveAgent, 'GET', '/health/live')
  return { ms: r.ms, status: r.status, error: r.error }
})
const logins = await Promise.all(
  input.operators.map(async ({ email }) => {
    const startMs = Date.now() - burstStart
    const r = await request(loginAgent, 'POST', '/api/v1/auth/login', {
      email,
      password: input.password,
    })
    return { startMs, endMs: Date.now() - burstStart, status: r.status, error: r.error }
  }),
)
const clearedAt = Date.now()
await sleep(3000)
bursting = false
const [namesDuring, liveDuring] = await Promise.all([namesProbe, liveProbe])
const namesAfter = await sequential(20)
process.stdout.write(
  JSON.stringify({
    burstStart,
    clearedAt,
    logins,
    namesBefore,
    namesDuring,
    namesAfter,
    liveDuring,
  }),
)
