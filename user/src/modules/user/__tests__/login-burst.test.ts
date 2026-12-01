import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { NextFunction, Request, Response } from 'express'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { initLoaders } from '../../../core/loaders/index.js'
import { hashPassword } from '../../../lib/password.js'
import User from '../user.model.js'

vi.mock('../../../core/loaders/mongoose', () => ({
  initMongoose: vi.fn(),
}))

vi.mock('../../../database/migrations/index', () => ({
  runMigrations: vi.fn(),
}))

vi.mock('../../../jobs/subscribers', () => ({
  initSubscribers: vi.fn(),
  shutdownSubscribers: vi.fn(),
}))

vi.mock('../../../lib/redis', () => ({
  initRedis: vi.fn(),
  closeRedis: vi.fn(),
  redisClient: {
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    quit: vi.fn(),
  },
  sharedClient: {
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    quit: vi.fn(),
  },
  streamClient: {
    connect: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    xadd: vi.fn().mockResolvedValue('1-0'),
    xreadgroup: vi.fn().mockResolvedValue(null),
    xgroup: vi.fn(),
    xack: vi.fn(),
    quit: vi.fn(),
  },
}))

vi.mock('../../../lib/logger', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  morganMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

// A shift change: the operators sign in at once, and every sign-in checks a password, which costs
// tens of milliseconds of CPU. Meanwhile user-service must keep answering everything else, such as
// performance's names call and the healthcheck, not only after the last password is checked.
const OPERATORS = 50
const PASSWORD = 'Burst-Operator-2026'

let server: http.Server
let port: number

// Every request on a connection of its own, as separate terminals and services send them, so no
// request waits behind another on the client side
function send(method: string, path: string, body?: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: data && { 'content-type': 'application/json', 'content-length': data.length },
      },
      res => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(data)
  })
}

const emails = Array.from({ length: OPERATORS }, (_, k) => `burst-${k}@example.com`)

describe('a burst of logins', () => {
  beforeAll(async () => {
    const app = await initLoaders()
    server = app.listen(0, '127.0.0.1')
    await new Promise(listening => server.once('listening', listening))
    port = (server.address() as AddressInfo).port
    // One hash serves them all: what the test needs is the checks at login
    const password = await hashPassword(PASSWORD)
    await User.insertMany(
      emails.map((email, k) => ({
        username: `burst${k}`,
        email,
        password,
        name: 'Operator',
        surname: `Burst${k}`,
        isActivated: true,
      })),
    )
  })

  afterAll(async () => {
    await new Promise(closed => server.close(closed))
  })

  it('leaves user-service answering other requests while the passwords are checked', async () => {
    // /health/live back to back for as long as the logins run: a GET passes express.static, which
    // looks for a file on libuv's threadpool, so it waits on a held event loop and on a full pool
    const probeAnsweredAt: number[] = []
    let bursting = true
    const probes = (async () => {
      while (bursting) {
        expect(await send('GET', '/health/live')).toBe(200)
        probeAnsweredAt.push(performance.now())
      }
    })()

    const loginAnsweredAt: number[] = []
    const statuses = await Promise.all(
      emails.map(async email => {
        const status = await send('POST', '/api/v1/auth/login', { email, password: PASSWORD })
        loginAnsweredAt.push(performance.now())
        return status
      }),
    )
    bursting = false
    await probes

    expect(statuses).toEqual(emails.map(() => 200))
    // Checking one password after another, the first login answers long before the last, and the
    // probes answer all along in between. Checks that hold the event loop, or that fill the
    // threadpool, leave the probes waiting until the logins are (nearly) all answered.
    const first = Math.min(...loginAnsweredAt)
    const last = Math.max(...loginAnsweredAt)
    const answeredMeanwhile = probeAnsweredAt.filter(at => at > first && at < last).length
    expect(answeredMeanwhile).toBeGreaterThanOrEqual(10)
  })
})
