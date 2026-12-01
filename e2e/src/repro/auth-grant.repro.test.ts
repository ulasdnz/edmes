// On demand, not in CI: work centers created at once with one token, then at once one production
// call per new id with the same token. A 404 means the creator could not see a work center it had
// just created. REPRO_SIZES and REPRO_ROUNDS set the bursts, REPRO_CONTAINERS=1 runs the services in
// containers. Run with `pnpm --filter e2e-tests exec vitest run --config vitest.repro.config.ts`.
import { execFile } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { inject, it } from 'vitest'
import { loginAsAdmin } from '../support/api.js'

const run = promisify(execFile)
const SIZES = (process.env.REPRO_SIZES ?? '50,100,200,400').split(',').map(Number)
const ROUNDS = Number(process.env.REPRO_ROUNDS ?? 3)

it('counts 404s on fresh work centers', { timeout: 3_600_000 }, async () => {
  const { api, userId } = await loginAsAdmin()
  const tagRun = Date.now().toString(36).toUpperCase()
  const uom = await api.post<{ _id: string }>('production', '/api/v1/uoms', {
    code: `RP-${tagRun}`,
    name: `Repro ${tagRun}`,
    symbol: 'pcs',
  })
  const product = await api.post<{ _id: string }>('production', '/api/v1/products', {
    code: `RP-${tagRun}-PART`,
    name: `Repro ${tagRun} part`,
    kind: 'finished',
    uomId: uom._id,
  })
  const { email, password } = inject('admin')
  const out = join(inject('logDir'), 'repro.jsonl')
  const urls = inject('urls')
  // Diagnostics only: a failed read says so instead of ending the count
  const redisCli = (...args: string[]) =>
    run('docker', ['exec', inject('containerIds').redis, 'redis-cli', ...args]).then(
      r => r.stdout.trim(),
      (error: Error) => `unavailable: ${error.message.split('\n')[0]}`,
    )

  for (const n of SIZES) {
    for (let round = 0; round < ROUNDS; round++) {
      // A fresh token each round, like a fresh seed
      const login = await fetch(`${urls.user}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      const { data } = (await login.json()) as { data: { token: string } }
      const headers = { authorization: `Bearer ${data.token}`, 'content-type': 'application/json' }
      const tag = `R${Date.now().toString(36)}`.toUpperCase()

      const created = await Promise.all(
        Array.from({ length: n }, async (_, i) => {
          const res = await fetch(`${urls['work-center']}/api/v1/work-centers`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ code: `${tag}-${i}`, name: `${tag} ${i}`, type: 'virtual' }),
          })
          const body = (await res.json()) as { data?: { _id: string }; error?: { code: string } }
          return { status: res.status, id: body.data?._id, code: body.error?.code }
        }),
      )
      // A create whose grant failed answers 503 and is undone; only the others must be visible
      const refused = created.filter(c => c.status !== 201).map(c => `${c.status} ${c.code}`)
      const ids = created.flatMap(c => (c.status === 201 && c.id ? [c.id] : []))

      // Visible: 400 work_center_not_physical. Not visible: 404 before the service runs.
      const answers = await Promise.all(
        ids.map(async id => {
          const res = await fetch(`${urls.production}/api/v1/product-standards`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              productId: product._id,
              workCenterId: id,
              idealOutputPerMinute: 1,
            }),
          })
          const body = (await res.json()) as { error?: { code: string } }
          return { id, status: res.status, code: body.error?.code }
        }),
      )
      const notFound = answers.filter(a => a.status === 404)
      const other = answers.filter(
        a => a.status !== 404 && a.code !== 'error.work_center_not_physical',
      )

      const cached = await redisCli('GET', `auth:ctx:${userId}`)
      const cachedIds: string[] = cached.startsWith('{') ? JSON.parse(cached).workCenterIds : []
      const ttl = await redisCli('TTL', `auth:ctx:${userId}`)
      const record = {
        n,
        round,
        refused,
        notFound: notFound.length,
        notFoundCodes: [...new Set(notFound.map(a => a.code))],
        authKeys: await redisCli('--scan', '--pattern', 'auth:*'),
        generation: await redisCli('GET', `auth:ctx:${userId}:gen`),
        other: other.map(a => `${a.status} ${a.code}`),
        missingFromCache: cached.startsWith('{')
          ? ids.filter(id => !cachedIds.includes(id)).length
          : null,
        cacheTtl: ttl,
      }
      await appendFile(out, `${JSON.stringify(record)}\n`)
      console.info(JSON.stringify(record))
    }
  }
})
