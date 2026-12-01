import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAbortError } from './api-error'
import { createApiClient } from './client'

const servers: Server[] = []

async function serve(delayMs = 0) {
  const server = createServer((req, res) => {
    req.resume()
    const timer = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"data":[]}')
    }, delayMs)
    res.on('close', () => clearTimeout(timer))
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

function client(baseUrl: string, timeoutMs?: number) {
  return createApiClient({
    baseUrl,
    getToken: () => 'tkn',
    getLocale: () => 'en',
    onUnauthorized: () => {},
    timeoutMs,
  }).fetchClient
}

type Client = ReturnType<typeof client>

const workCenters = (c: Client, include?: string) =>
  c.GET('/monitoring/work-centers', { params: { query: { include } } })

const production = (c: Client, range: 'currentShift' | 'today' | 'last7Days' | 'last30Days') =>
  c.GET('/monitoring/production', { params: { query: { range } } })

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))),
  )
})

describe('request timeouts', () => {
  // The Live floor's request took 22.1 s beside long loads: real seconds, past the 15 s default
  it('waits for a monitoring read the server answers after the default timeout', async () => {
    const baseUrl = await serve(16_000)
    const { data } = await workCenters(client(baseUrl), 'state,job,production,oee,operators')
    expect(data).toEqual({ data: [] })
  }, 30_000)

  it.each<[string, (c: Client) => Promise<unknown>]>([
    ['the work centers', c => workCenters(c)],
    ['the plant card', c => c.GET('/monitoring/plant')],
    ['the production chart', c => production(c, 'last30Days')],
  ])('gives %s its own timeout, not the one of other endpoints', async (_name, read) => {
    const baseUrl = await serve(200)
    await expect(read(client(baseUrl, 50))).resolves.toMatchObject({ data: { data: [] } })
  })

  it.each<[string, number, (c: Client) => Promise<unknown>]>([
    ['work-centers without include', 65_000, c => workCenters(c)],
    ['work-centers, urgency rows', 65_000, c => workCenters(c, 'state,stops')],
    ['work-centers, Live floor', 65_000, c => workCenters(c, 'state,job,production,oee,operators')],
    ['work-centers with oeePrevious', 170_000, c => workCenters(c, 'job,oee, oeePrevious')],
    ['plant', 170_000, c => c.GET('/monitoring/plant')],
    ['production currentShift', 65_000, c => production(c, 'currentShift')],
    ['production today', 170_000, c => production(c, 'today')],
    ['production last7Days', 170_000, c => production(c, 'last7Days')],
    ['production last30Days', 540_000, c => production(c, 'last30Days')],
    ['another endpoint', 15_000, c => c.GET('/users/languages')],
  ])('ends %s after %i ms', async (_name, ms, read) => {
    const baseUrl = await serve()
    // Calls through: only records which deadline the request was given
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    await read(client(baseUrl))
    expect(timeout.mock.calls).toEqual([[ms]])
  })

  it("still ends a monitoring read when the caller's signal aborts", async () => {
    const baseUrl = await serve(5000)
    const caller = new AbortController()
    setTimeout(() => caller.abort(), 50)
    await expect(
      client(baseUrl).GET('/monitoring/plant', { signal: caller.signal }),
    ).rejects.toSatisfy(isAbortError)
  })
})

// Node's fetch follows a Request's signal through a weak reference to the Request it came from.
// The client wraps each request in a second Request, so a full collection between the two could
// drop the first one and, with it, the caller's signal.
describe('the caller’s signal across a garbage collection', () => {
  it('still ends a request when the collector runs before the signal fires', async () => {
    const v8 = await import('node:v8')
    const vm = await import('node:vm')
    v8.setFlagsFromString('--expose-gc')
    const collect = vm.runInNewContext('gc') as () => void

    const c = client(await serve(1000))
    const answer = c.GET('/users', { signal: AbortSignal.timeout(50) }).then(
      () => 'answered',
      (error: unknown) => (error as { kind?: string }).kind,
    )
    for (let i = 0; i < 5; i++) {
      collect()
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(await answer).toBe('timeout')
  })
})
