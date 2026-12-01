import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MongoClient } from 'mongodb'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { loginAsAdmin } from './support/api.js'
import { startService, stopService } from './support/services.js'

const run = promisify(execFile)

type StreamEntry = { id: string; type: string; data: Record<string, string> }

// The stream as Redis holds it, after `after` (exclusive)
async function readStream(stream: string, after: string): Promise<StreamEntry[]> {
  const { stdout } = await run('docker', [
    'exec',
    inject('containerIds').redis,
    'redis-cli',
    '--json',
    'XRANGE',
    stream,
    `(${after}`,
    '+',
  ])
  const entries = JSON.parse(stdout) as [string, string[]][]
  return entries.map(([id, fields]) => {
    const values = Object.fromEntries(
      fields.flatMap((_, i) => (i % 2 === 0 ? [[fields[i], fields[i + 1]]] : [])),
    )
    return { id, type: values.type, data: JSON.parse(values.data) }
  })
}

async function lastStreamId(stream: string) {
  const { stdout } = await run('docker', [
    'exec',
    inject('containerIds').redis,
    'redis-cli',
    '--json',
    'XREVRANGE',
    stream,
    '+',
    '-',
    'COUNT',
    '1',
  ])
  const [last] = JSON.parse(stdout) as [string, string[]][]
  return last?.[0] ?? '0-0'
}

// Redis stream ids are `<ms>-<seq>` from one clock, so they order events across streams
const streamOrder = (a: string, b: string) => {
  const [am, as] = a.split('-').map(BigInt)
  const [bm, bs] = b.split('-').map(BigInt)
  return am === bm ? Number(as - bs) : Number(am - bm)
}

describe("the creator's grant to a new work center", () => {
  let mongo: MongoClient
  beforeAll(async () => {
    mongo = await MongoClient.connect(inject('mongoUrl'))
  })
  afterAll(async () => {
    await mongo?.close()
  })

  const body = (code: string) => ({ code, name: code, type: 'virtual' })

  it('answers 503 and leaves nothing behind when user-service cannot take the grant', async () => {
    const { api } = await loginAsAdmin()
    const code = `GRANT-DOWN-${Date.now().toString(36)}`.toUpperCase()
    // The caller's auth context is cached, so work-center authenticates without user-service
    await api.get('work-center', '/api/v1/work-centers?limit=1')
    const before = await lastStreamId('events.work_center')

    await stopService('user')
    let failed: Error | undefined
    try {
      failed = await api
        .post('work-center', '/api/v1/work-centers', body(code))
        .then(() => undefined)
        .catch(error => error as Error)
    } finally {
      await startService('user')
    }

    expect(failed?.message).toMatch(/answered 503: .*"work_center\.create_unavailable"/)
    const workCenters = mongo.db('e2e-work-center').collection('workcenters')
    expect(await workCenters.countDocuments({ code })).toBe(0)
    const emitted = await readStream('events.work_center', before)
    expect(emitted.filter(e => e.type === 'work_center.created')).toEqual([])

    const retried = await api.post<{ _id: string }>(
      'work-center',
      '/api/v1/work-centers',
      body(code),
    )
    expect(await workCenters.countDocuments({ code })).toBe(1)
    const me = await api.get<{ workCenterIds: string[] }>('user', '/api/v1/users/me')
    expect(me.workCenterIds).toContain(retried._id)
  })

  // A consumer that acts on work_center.created and looks at the creator's access finds the grant
  it('announces the work center only after the grant is written', async () => {
    const { api, userId } = await loginAsAdmin()
    const code = `GRANT-OK-${Date.now().toString(36)}`.toUpperCase()
    const userBefore = await lastStreamId('events.user')
    const workCenterBefore = await lastStreamId('events.work_center')

    const created = await api.post<{ _id: string }>(
      'work-center',
      '/api/v1/work-centers',
      body(code),
    )

    const granted = (await readStream('events.user', userBefore)).find(
      e => e.type === 'user.updated' && e.data.userId === userId,
    )
    const announced = (await readStream('events.work_center', workCenterBefore)).find(
      e => e.type === 'work_center.created' && e.data.workCenterId === created._id,
    )
    if (!granted || !announced) {
      throw new Error(`user.updated: ${granted?.id}, work_center.created: ${announced?.id}`)
    }
    expect(streamOrder(granted.id, announced.id)).toBeLessThan(0)
  })
})
